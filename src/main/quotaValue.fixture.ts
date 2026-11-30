import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach } from 'vitest';
import { localDay } from '@shared/activityCounts';
import { FIVE_HOUR_MS, WEEK_MS } from '@shared/quotaValue';
import type { ActivityEvent, HistorySample } from '@shared/types';
import { openActivityDb, type Db } from './activityDb';
import type { QuotaCredentialContext } from './quotaValue';

const dir = mkdtempSync(path.join(tmpdir(), 'spillway-quota-value-'));
let db: Db;
let seq = 0;

beforeEach(() => {
  db = openActivityDb(path.join(dir, `${seq++}.db`), 'cd'.repeat(32));
});
afterEach(() => db.close());
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const BASE = new Date(2026, 10, 23, 10, 0, 0, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY_MIN = 24 * 60;
const at = (minutes: number) => new Date(BASE + minutes * MIN).toISOString();

function insertReq(minutes: number, patch: Partial<ActivityEvent> & { costUsd?: number }): void {
  const e: ActivityEvent & { costUsd?: number } = {
    at: at(minutes),
    requestId: `q${seq++}`,
    selectionId: null,
    upstreamId: null,
    source: 'proxy',
    provider: 'antigravity',
    model: 'gemini-4-neon',
    effectiveModel: 'gemini-4-neon',
    reasoningEffort: 'medium',
    authIndex: 'ag-1',
    stream: true,
    failed: false,
    statusCode: 200,
    error: null,
    latencyMs: 10,
    ttftMs: 1,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    sessionId: null,
    movedFrom: null,
    userAgent: null,
    client: 'antigravity-acp',
    ...patch,
  };
  db.prepare('INSERT INTO requests (day, failed, event) VALUES (?, ?, ?)').run(localDay(Date.parse(e.at)), e.failed ? 1 : 0, JSON.stringify(e));
}

function sample(
  minutes: number,
  used: HistorySample['used'],
  resets?: HistorySample['resets'],
  observed?: HistorySample['observed'],
): HistorySample {
  return {
    at: at(minutes),
    used,
    ...(resets ? { resets } : {}),
    ...(observed ? { observed } : {}),
  };
}

const agCred: QuotaCredentialContext = {
  id: 'antigravity-a.json',
  authIndex: 'ag-1',
  provider: 'antigravity',
  planLabel: 'Ultra',
  windows: [
    { key: 'ag_summary:gemini-5h', durationMs: FIVE_HOUR_MS, scoped: true },
    { key: 'ag_summary:gemini-weekly', durationMs: WEEK_MS, scoped: true },
    { key: 'ag_summary:3p-5h', durationMs: FIVE_HOUR_MS, scoped: true },
    { key: 'ag_summary:3p-weekly', durationMs: WEEK_MS, scoped: true },
    { key: 'ag:gemini-4-neon-medium', durationMs: FIVE_HOUR_MS, scoped: true },
  ],
};

const claudeCred = (id: string, authIndex: string, planLabel: string): QuotaCredentialContext => ({
  id,
  authIndex,
  provider: 'claude',
  planLabel,
  windows: [
    { key: 'five_hour', durationMs: FIVE_HOUR_MS, scoped: false },
    { key: 'seven_day', durationMs: WEEK_MS, scoped: false },
    { key: 'seven_day_fable', durationMs: WEEK_MS, scoped: true },
  ],
});

export { db, BASE, MIN, HOUR, DAY_MIN, insertReq, sample, agCred, claudeCred };
