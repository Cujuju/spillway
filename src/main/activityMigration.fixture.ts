import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, expect, vi } from 'vitest';
import { addEvent, emptyCounts, localDay } from '@shared/activityCounts';
import type { ActivityCounts, ActivityEvent } from '@shared/types';
import { openActivityDb, totalKey, type Db } from './activityDb';
import { ActivityLog } from './activityStore';
import { addToTotals, readTotals, type ActivityTotal } from './activityTotals';
import { identityKey, rememberUsage, type IdentityRow } from './usageLedger';

const dir = mkdtempSync(path.join(tmpdir(), 'spillway-migration-'));
const key = 'cd'.repeat(32);
let db: Db;
function setDb(value: Db): void { db = value; }
let sequence = 0;
const legacyPath = () => path.join(dir, `legacy-${sequence++}`);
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

export { dir, key, db, event, store, baseline, rows, sum, DECODE_MARKER, decodeCounts, stream, identity, withoutDecode, storeHours, mergeMetadata, proxyTotals, appendMatchedStream, legacyPath, setDb };
