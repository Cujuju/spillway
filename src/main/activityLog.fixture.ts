import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, vi } from 'vitest';
import { type ActivityEvent } from '@shared/types';

const dir = mkdtempSync(path.join(tmpdir(), 'spillway-activity-'));
const dbFile = path.join(dir, 'activity.db');
const legacyDir = path.join(dir, 'activity');
const retention = { days: 30 };
const secrets = { databaseKey: 'ab'.repeat(32) };
vi.mock('./paths', () => ({ appPaths: { activityDb: dbFile, legacyActivityDir: legacyDir } }));
vi.mock('./settingsStore', () => ({
  getSettings: () => ({ activity: { retentionDays: retention.days } }),
  getSecrets: () => secrets,
}));

const { localDay } = await import('@shared/activityCounts');
const { activityLog, lastDays, oldestKeptDay } = await import('./activityLog');
const { addToTotals, toBucket } = await import('./activityTotals');
const hourlyBuckets = (events: ActivityEvent[]) => {
  const totals = new Map<string, import('./activityTotals').ActivityTotal>();
  for (const e of events) addToTotals(totals, e);
  return [...totals.values()].map(toBucket);
};
const { totalKey } = await import('./activityDb');
afterAll(() => {
  activityLog.close();
  rmSync(dir, { recursive: true, force: true });
});

const event = (at: Date, patch: Partial<ActivityEvent> = {}): ActivityEvent => ({
  at: at.toISOString(), requestId: `r-${at.getTime()}`, selectionId: null, upstreamId: null, source: 'proxy', provider: 'claude', model: 'opus', authIndex: 'a1',
  stream: true, failed: false, statusCode: null, error: null, latencyMs: 100, ttftMs: 10, inputTokens: 10, outputTokens: 5, cachedTokens: 1, cacheWriteTokens: 2, sessionId: null, movedFrom: null, userAgent: null, client: null,
  ...patch,
});
const storedCount = () => activityLog.daySummaries().reduce((n, d) => n + d.requests, 0);
const summary = (day: string) => activityLog.daySummaries().find((d) => d.day === day);
const daysAgo = (n: number, hour = 12) => {
  const t = new Date();
  return new Date(t.getFullYear(), t.getMonth(), t.getDate() - n, hour);
};

export { dir, dbFile, legacyDir, retention, secrets, localDay, activityLog, lastDays, oldestKeptDay, addToTotals, hourlyBuckets, totalKey, event, storedCount, summary, daysAgo };
