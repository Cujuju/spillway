import path from 'node:path';
import { expect, it } from 'vitest';
import { localHourStart } from '@shared/activityCounts';
import { openActivityDb, openKeyed } from './activityDb';
import { backfillRetainedDecodeTotals } from './activityMigration';
import { ActivityLog } from './activityStore';
import { storedTotalKey } from './activityTotals';
import { countedUsage, identityEvent, identityKey, rememberUsage } from './usageLedger';
import { dir, key, db, rows, sum, DECODE_MARKER, decodeCounts, stream, identity, withoutDecode, storeHours, mergeMetadata, proxyTotals, appendMatchedStream, setDb } from './activityMigration.fixture';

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
  setDb(openActivityDb(file, key));
  expect(countedUsage(identity(kept))).toMatchObject(decodeCounts);
  expect([...ignored, accounted].map(identity)).toEqual(untouched);
  expect(rows()).toContainEqual(expect.objectContaining({ start: localHourStart(Date.parse(kept.at)), source: 'proxy', ...decodeCounts }));
  expect(sum(rows())).toMatchObject({ decodeCount: 2, decodeMs: 2 * decodeCounts.decodeMs, decodeTokens: 2 * decodeCounts.decodeTokens });
  const once = { rows: rows(), identity: identity(kept) };
  db.transaction(() => backfillRetainedDecodeTotals(db))();
  db.close();
  setDb(openActivityDb(file, key));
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
  setDb(openKeyed(file, key));
  expect({ rows: rows(), identity: identity(e) }).toEqual(before);
  expect(db.prepare('SELECT 1 FROM meta WHERE key = ?').get(DECODE_MARKER)).toBeUndefined();
});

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
  setDb(openActivityDb(file, key));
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
  setDb(openActivityDb(file, key));
  for (const total of proxyTotals()) {
    const owner = (total.reasoningEffort ?? null) === null;
    expect(total).toMatchObject(owner ? decodeCounts : { decodeCount: 0, decodeMs: 0, decodeTokens: 0 });
  }
  expect(identityEvent(identity(proxy)).reasoningEffort).toBeUndefined();
});

it('rejects ambiguous fallback client identities on recycled row IDs even within the five-minute window', () => {
  const now = Date.now();
  const staleAt = new Date(now - 2 * 60_000).toISOString();
  const at = new Date(now).toISOString();
  const staleClient = stream({ at: staleAt, source: 'client-log', upstreamId: null, sessionId: 'shared-session', reasoningEffort: mergeMetadata.reasoningEffort });
  rememberUsage(db, staleClient, 1);
  db.prepare('UPDATE usage_identities SET matched = 1 WHERE key = ?').run(identityKey(staleClient));
  const log = new ActivityLog({ activityDb: db.name, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  const proxy = stream({ at, upstreamId: null, sessionId: 'shared-session' });
  const client = stream({ at, upstreamId: null, source: 'client-log', ...mergeMetadata, sessionId: 'shared-session' });
  try {
    log.append(stream({ at, stream: false, reasoningEffort: mergeMetadata.reasoningEffort }));
    log.append(proxy);
    log.append(client);
    expect(identity(client).row_id).toBe(identity(proxy).row_id);
  } finally { log.close(); }
  db.prepare('UPDATE usage_identities SET row_id = ? WHERE key = ?').run(identity(proxy).row_id, identityKey(staleClient));
  db.exec(`UPDATE usage_identities SET event = ${withoutDecode('event')}; UPDATE activity_totals SET total = ${withoutDecode('total')};`);
  db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  const file = db.name;
  db.close();
  setDb(openActivityDb(file, key));
  for (const total of proxyTotals()) {
    const owner = (total.reasoningEffort ?? null) === null;
    expect(total).toMatchObject(owner ? decodeCounts : { decodeCount: 0, decodeMs: 0, decodeTokens: 0 });
  }
  expect(identityEvent(identity(proxy)).reasoningEffort).toBeUndefined();
});

it('keeps a client-first stream on its recorded no-effort bucket when effort arrived only on a later replay', () => {
  const at = new Date().toISOString();
  const upstreamId = 'replayed-effort-stream';
  const client = stream({ at, upstreamId, source: 'client-log' });
  const proxy = stream({ at, upstreamId });
  const log = new ActivityLog({ activityDb: db.name, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  try {
    log.append(client);
    log.append(proxy);
    log.append({ ...client, reasoningEffort: mergeMetadata.reasoningEffort });
  } finally { log.close(); }
  db.exec(`UPDATE usage_identities SET event = ${withoutDecode('event')}; UPDATE activity_totals SET total = ${withoutDecode('total')};`);
  db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  const file = db.name;
  db.close();
  setDb(openActivityDb(file, key));
  expect(proxyTotals()).toMatchObject([decodeCounts]);
  expect(proxyTotals()[0]?.reasoningEffort).toBeUndefined();
  expect(identityEvent(identity(proxy)).reasoningEffort).toBeUndefined();
  expect(countedUsage(identity(proxy))).toMatchObject(decodeCounts);
});

it('proves a client-first high-effort owner from recorded totals even when a recycled row ID has an ambiguous fallback client', () => {
  const now = Date.now();
  const staleAt = new Date(now - 2 * 60_000).toISOString();
  const at = new Date(now).toISOString();
  const staleClient = stream({ at: staleAt, source: 'client-log', upstreamId: null, sessionId: 'shared-session', reasoningEffort: mergeMetadata.reasoningEffort });
  rememberUsage(db, staleClient, 1);
  db.prepare('UPDATE usage_identities SET matched = 1 WHERE key = ?').run(identityKey(staleClient));
  const log = new ActivityLog({ activityDb: db.name, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  const client = stream({ at, upstreamId: null, source: 'client-log', ...mergeMetadata, sessionId: 'shared-session' });
  const proxy = stream({ at, upstreamId: null, sessionId: 'shared-session' });
  try {
    log.append(stream({ at, stream: false }));
    log.append(client);
    log.append(proxy);
    expect(identity(client).row_id).toBe(identity(proxy).row_id);
  } finally { log.close(); }
  db.prepare('UPDATE usage_identities SET row_id = ? WHERE key = ?').run(identity(proxy).row_id, identityKey(staleClient));
  db.prepare("UPDATE usage_identities SET event = json_remove(event, '$.reasoningEffort') WHERE key = ?").run(identityKey(proxy));
  db.exec(`UPDATE usage_identities SET event = ${withoutDecode('event')}; UPDATE activity_totals SET total = ${withoutDecode('total')};`);
  db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  const file = db.name;
  db.close();
  setDb(openActivityDb(file, key));
  for (const total of proxyTotals()) {
    const owner = total.reasoningEffort === mergeMetadata.reasoningEffort;
    expect(total).toMatchObject(owner ? decodeCounts : { decodeCount: 0, decodeMs: 0, decodeTokens: 0 });
  }
  expect(identityEvent(identity(proxy)).reasoningEffort).toBe(mergeMetadata.reasoningEffort);
});

it('credits the high-effort bucket when client replayed with high before proxy arrived alongside an unrelated no-effort bucket', () => {
  const at = new Date().toISOString();
  const upstreamId = 'pre-proxy-replayed-effort';
  const client = stream({ at, upstreamId, source: 'client-log' });
  const proxy = stream({ at, upstreamId });
  const log = new ActivityLog({ activityDb: db.name, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  try {
    log.append(stream({ at, stream: false }));
    log.append(client);
    log.append({ ...client, reasoningEffort: mergeMetadata.reasoningEffort });
    log.append(proxy);
  } finally { log.close(); }
  db.prepare("UPDATE usage_identities SET event = json_remove(event, '$.reasoningEffort') WHERE key = ?").run(identityKey(proxy));
  db.exec(`UPDATE usage_identities SET event = ${withoutDecode('event')}; UPDATE activity_totals SET total = ${withoutDecode('total')};`);
  db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  const file = db.name;
  db.close();
  setDb(openActivityDb(file, key));
  for (const total of proxyTotals()) {
    const owner = total.reasoningEffort === mergeMetadata.reasoningEffort;
    expect(total).toMatchObject(owner ? decodeCounts : { decodeCount: 0, decodeMs: 0, decodeTokens: 0 });
  }
  expect(identityEvent(identity(proxy)).reasoningEffort).toBe(mergeMetadata.reasoningEffort);
  expect(countedUsage(identity(proxy))).toMatchObject(decodeCounts);
});

it('loads sibling effort buckets for uncertain non-stream peers sharing a base key', () => {
  const at = new Date().toISOString();
  const lowClient = stream({ at, upstreamId: 'low-peer', source: 'client-log', stream: false, reasoningEffort: 'low', inputTokens: 100 });
  const lowProxy = stream({ at, upstreamId: 'low-peer', stream: false, inputTokens: 100 });
  const highProxy = stream({ at, upstreamId: 'high-stream', inputTokens: 100 });
  const highClient = stream({ at, upstreamId: 'high-stream', source: 'client-log', ...mergeMetadata, inputTokens: 100 });
  const log = new ActivityLog({ activityDb: db.name, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  try {
    log.append(lowClient);
    log.append(lowProxy);
    log.append(highProxy);
    log.append(highClient);
  } finally { log.close(); }
  db.prepare("UPDATE usage_identities SET event = json_remove(event, '$.reasoningEffort') WHERE key = ?").run(identityKey(lowProxy));
  db.exec(`UPDATE usage_identities SET event = ${withoutDecode('event')}; UPDATE activity_totals SET total = ${withoutDecode('total')};`);
  db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  const file = db.name;
  db.close();
  setDb(openActivityDb(file, key));
  expect(proxyTotals().find((t) => !t.reasoningEffort)).toMatchObject(decodeCounts);
  expect(proxyTotals().find((t) => t.reasoningEffort === 'low')).toMatchObject({ decodeCount: 0, decodeMs: 0, decodeTokens: 0 });
  expect(identityEvent(identity(highProxy)).reasoningEffort).toBeUndefined();
});

it('stores the merged metadata on live proxy identities and their totals', () => {
  const proxy = appendMatchedStream(true);
  expect(identityEvent(identity(proxy))).toMatchObject(mergeMetadata);
  expect(proxyTotals()).toMatchObject([{ reasoningEffort: mergeMetadata.reasoningEffort, thinkingTokens: mergeMetadata.thinkingTokens, ...decodeCounts }]);
});
