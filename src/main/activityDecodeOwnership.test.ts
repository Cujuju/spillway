import path from 'node:path';
import { expect, it } from 'vitest';
import { addEvent, emptyCounts, localDay, localHourStart } from '@shared/activityCounts';
import type { ActivityEvent } from '@shared/types';
import { openActivityDb } from './activityDb';
import { ActivityLog } from './activityStore';
import { storedTotalKey, type ActivityTotal } from './activityTotals';
import { identityEvent, identityKey } from './usageLedger';
import { dir, key, db, DECODE_MARKER, stream, identity, withoutDecode, mergeMetadata, proxyTotals, setDb } from './activityMigration.fixture';

it('solves same-hour effort ownership jointly without greedy tie-break loss', () => {
  const at = new Date().toISOString();
  const c140 = stream({ at, upstreamId: 'u140', source: 'client-log', inputTokens: 140 });
  const p140 = stream({ at, upstreamId: 'u140', inputTokens: 140 });
  const p120 = stream({ at, upstreamId: 'u120', inputTokens: 120 });
  const c120 = stream({ at, upstreamId: 'u120', source: 'client-log', ...mergeMetadata, inputTokens: 120 });
  const p130 = stream({ at, upstreamId: 'u130', inputTokens: 130 });
  const c130 = stream({ at, upstreamId: 'u130', source: 'client-log', ...mergeMetadata, inputTokens: 130 });
  const log = new ActivityLog({ activityDb: db.name, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  try {
    log.append(c140);
    log.append({ ...c140, reasoningEffort: mergeMetadata.reasoningEffort });
    log.append(p140);
    log.append(p120);
    log.append(c120);
    log.append(p130);
    log.append(c130);
  } finally { log.close(); }
  db.prepare("UPDATE usage_identities SET event = json_remove(event, '$.reasoningEffort') WHERE key = ?").run(identityKey(p140));
  db.exec(`UPDATE usage_identities SET event = ${withoutDecode('event')}; UPDATE activity_totals SET total = ${withoutDecode('total')};`);
  db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  const file = db.name;
  db.close();
  setDb(openActivityDb(file, key));
  expect(proxyTotals().find((t) => t.reasoningEffort === mergeMetadata.reasoningEffort)).toMatchObject({ decodeCount: 1, decodeMs: 1000, decodeTokens: 100 });
  expect(proxyTotals().find((t) => !t.reasoningEffort)).toMatchObject({ decodeCount: 2, decodeMs: 2000, decodeTokens: 200 });
  expect(identityEvent(identity(p140)).reasoningEffort).toBe(mergeMetadata.reasoningEffort);
  expect(identityEvent(identity(p120)).reasoningEffort).toBeUndefined();
  expect(identityEvent(identity(p130)).reasoningEffort).toBeUndefined();
});

it('leaves ambiguous multi-allocation streams unset rather than swapping decode times or effort', () => {
  const at = new Date().toISOString();
  // Two pairs of streams with equal total latency/ttft/tokens per bucket allow swapping between high and no-effort.
  const specs = [
    { id: 'a1', high: true, latencyMs: 2_000, ttftMs: 1_000 },
    { id: 'a2', high: true, latencyMs: 3_000, ttftMs: 2_000 },
    { id: 'b1', high: false, latencyMs: 3_000, ttftMs: 1_000 },
    { id: 'b2', high: false, latencyMs: 2_000, ttftMs: 2_000 },
  ];
  const log = new ActivityLog({ activityDb: db.name, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  const proxies: ActivityEvent[] = [];
  try {
    for (const s of specs) {
      const client = stream({ at, upstreamId: s.id, source: 'client-log', ...mergeMetadata, latencyMs: null, ttftMs: null });
      const proxy = stream({ at, upstreamId: s.id, latencyMs: s.latencyMs, ttftMs: s.ttftMs });
      proxies.push(proxy);
      if (s.high) { log.append(client); log.append(proxy); }
      else { log.append(proxy); log.append(client); }
    }
  } finally { log.close(); }
  for (const p of proxies) db.prepare("UPDATE usage_identities SET event = json_remove(event, '$.reasoningEffort') WHERE key = ?").run(identityKey(p));
  db.exec(`UPDATE usage_identities SET event = ${withoutDecode('event')}; UPDATE activity_totals SET total = ${withoutDecode('total')};`);
  db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  const file = db.name;
  db.close();
  setDb(openActivityDb(file, key));
  for (const total of proxyTotals()) expect(total).toMatchObject({ decodeCount: 0, decodeMs: 0, decodeTokens: 0 });
  for (const p of proxies) expect(identityEvent(identity(p)).reasoningEffort).toBeUndefined();
});

it('resolves a large unambiguous group iteratively without overflowing the call stack', () => {
  const at = '2026-10-20T12:00:00Z';
  const count = 5_000;
  const total: ActivityTotal = { ...emptyCounts(), day: localDay(Date.parse(at)), start: localHourStart(Date.parse(at)),
    provider: 'claude', authIndex: 'a', model: 'claude-opus-5-5', client: 'cli', source: 'proxy', reasoningEffort: 'high' };
  const insertReq = db.prepare('INSERT INTO requests (day, failed, event) VALUES (?, 0, ?)');
  const insertId = db.prepare('INSERT INTO usage_identities (key, event, row_id, matched, source, at, provider, client) VALUES (?, ?, ?, 1, ?, ?, ?, ?)');
  const day = localDay(Date.parse(at));
  const start = localHourStart(Date.parse(at));
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const e = stream({ at, requestId: `big-${i}`, reasoningEffort: 'high' });
      addEvent(total, e);
      const id = Number(insertReq.run(day, JSON.stringify(e)).lastInsertRowid);
      insertId.run(identityKey(e), JSON.stringify({
        costUsd: 0, uncachedCostUsd: 0, latencyCount: 1, latencySumMs: e.latencyMs, ttftCount: 1, ttftSumMs: e.ttftMs,
        totalStart: start, totalDay: day, requestId: e.requestId, model: e.model, authIndex: e.authIndex,
        sessionId: null, turnKey: null, thinkingTokens: null, detail: true,
        inputTokens: e.inputTokens, outputTokens: e.outputTokens, cachedTokens: e.cachedTokens,
        cacheWriteTokens: e.cacheWriteTokens, failed: false,
      }), id, 'proxy', at, e.provider, e.client);
    }
    const preUpgrade = { ...total, decodeCount: 0, decodeMs: 0, decodeTokens: 0 };
    db.prepare('INSERT INTO activity_totals (key, total) VALUES (?, ?)').run(storedTotalKey(total), JSON.stringify(preUpgrade));
    db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  })();
  const file = db.name;
  db.close();
  setDb(openActivityDb(file, key));
  expect(proxyTotals()).toMatchObject([{ reasoningEffort: 'high', decodeCount: count, decodeMs: count * 1_000, decodeTokens: count * 100 }]);
});

it('groups interchangeable peers so forced owners still backfill quickly even alongside 5,000 interchangeable streams', () => {
  const at = '2026-10-20T12:00:00Z';
  const day = localDay(Date.parse(at));
  const start = localHourStart(Date.parse(at));
  const interchangeable = 5_000;
  const highTotal: ActivityTotal = { ...emptyCounts(), day, start, provider: 'claude', authIndex: 'a', model: 'claude-opus-5-5', client: 'cli', source: 'proxy', reasoningEffort: 'high' };
  const baseTotal: ActivityTotal = { ...emptyCounts(), day, start, provider: 'claude', authIndex: 'a', model: 'claude-opus-5-5', client: 'cli', source: 'proxy' };
  const insertReq = db.prepare('INSERT INTO requests (day, failed, event) VALUES (?, 0, ?)');
  const insertId = db.prepare('INSERT INTO usage_identities (key, event, row_id, matched, source, at, provider, client) VALUES (?, ?, ?, 1, ?, ?, ?, ?)');
  const seed = (e: ActivityEvent, bucket: ActivityTotal) => {
    addEvent(bucket, e);
    const id = Number(insertReq.run(day, JSON.stringify(e)).lastInsertRowid);
    insertId.run(identityKey(e), JSON.stringify({
      costUsd: 0, uncachedCostUsd: 0, latencyCount: 1, latencySumMs: e.latencyMs, ttftCount: 1, ttftSumMs: e.ttftMs,
      totalStart: start, totalDay: day, requestId: e.requestId, model: e.model, authIndex: e.authIndex,
      sessionId: null, turnKey: null, thinkingTokens: null, detail: true,
      inputTokens: e.inputTokens, outputTokens: e.outputTokens, cachedTokens: e.cachedTokens,
      cacheWriteTokens: e.cacheWriteTokens, failed: false,
    }), id, 'proxy', at, e.provider, e.client);
  };
  const forced = stream({ at, requestId: 'forced-high', reasoningEffort: 'high', inputTokens: 999_999, outputTokens: 250, latencyMs: 3_000, ttftMs: 1_000 });
  db.transaction(() => {
    seed(forced, highTotal);
    for (let i = 0; i < interchangeable; i++) {
      seed(stream({ at, requestId: `swap-${i}`, reasoningEffort: 'high' }), i < interchangeable / 2 ? highTotal : baseTotal);
    }
    for (const t of [highTotal, baseTotal]) {
      db.prepare('INSERT INTO activity_totals (key, total) VALUES (?, ?)').run(storedTotalKey(t), JSON.stringify({ ...t, decodeCount: 0, decodeMs: 0, decodeTokens: 0 }));
    }
    db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  })();
  const file = db.name;
  db.close();
  const started = performance.now();
  setDb(openActivityDb(file, key));
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(proxyTotals().find((t) => t.reasoningEffort === 'high')).toMatchObject({ decodeCount: 1, decodeMs: 2_000, decodeTokens: 250 });
  expect(proxyTotals().find((t) => !t.reasoningEffort)).toMatchObject({ decodeCount: 0, decodeMs: 0, decodeTokens: 0 });
  expect(identityEvent(identity(forced)).reasoningEffort).toBe('high');
});

it.each([
  { label: 'ledger client hints', peerCount: 320, replayedClient: false, allClientFirst: false },
  { label: 'retained effort witness for pre-proxy client replays', peerCount: 700, replayedClient: true, allClientFirst: false },
  { label: 'depth-0 forced invariance for mixed pre/post-proxy replays', peerCount: 700, replayedClient: true, allClientFirst: true },
])('preserves a forced owner via $label alongside $peerCount distinct-latency peers', ({ peerCount, replayedClient, allClientFirst }) => {
  const at = '2026-10-20T12:00:00Z';
  const day = localDay(Date.parse(at));
  const start = localHourStart(Date.parse(at));
  const highTotal: ActivityTotal = { ...emptyCounts(), day, start, provider: 'claude', authIndex: 'a', model: 'claude-opus-5-5', client: 'cli', source: 'proxy', reasoningEffort: 'high' };
  const baseTotal: ActivityTotal = { ...emptyCounts(), day, start, provider: 'claude', authIndex: 'a', model: 'claude-opus-5-5', client: 'cli', source: 'proxy' };
  const insertReq = db.prepare('INSERT INTO requests (day, failed, event) VALUES (?, 0, ?)');
  const insertId = db.prepare('INSERT INTO usage_identities (key, event, row_id, matched, source, at, provider, client, upstream_id) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)');
  const seedPair = (e: ActivityEvent, clientFirst: boolean, bucket: ActivityTotal) => {
    addEvent(bucket, e);
    const id = Number(insertReq.run(day, JSON.stringify({ ...e, reasoningEffort: 'high' })).lastInsertRowid);
    const clientJson = JSON.stringify({
      costUsd: 0, uncachedCostUsd: 0, latencyCount: 0, latencySumMs: 0, ttftCount: 0, ttftSumMs: 0,
      ...(replayedClient ? {} : { reasoningEffort: 'high' }), totalStart: start, totalDay: day, requestId: `c-${e.requestId}`, model: e.model, authIndex: null,
      sessionId: null, turnKey: null, thinkingTokens: null, detail: true,
      inputTokens: e.inputTokens, outputTokens: e.outputTokens, cachedTokens: e.cachedTokens,
      cacheWriteTokens: e.cacheWriteTokens, failed: false,
    });
    const proxyJson = JSON.stringify({
      costUsd: 0, uncachedCostUsd: 0, latencyCount: 1, latencySumMs: e.latencyMs, ttftCount: 1, ttftSumMs: e.ttftMs,
      totalStart: start, totalDay: day, requestId: e.requestId, model: e.model, authIndex: e.authIndex,
      sessionId: null, turnKey: null, thinkingTokens: null, detail: true,
      inputTokens: e.inputTokens, outputTokens: e.outputTokens, cachedTokens: e.cachedTokens,
      cacheWriteTokens: e.cacheWriteTokens, failed: false,
    });
    if (clientFirst) {
      insertId.run(`client-log:c-${e.requestId}`, clientJson, id, 'client-log', at, e.provider, e.client, e.upstreamId);
      insertId.run(identityKey(e), proxyJson, id, 'proxy', at, e.provider, e.client, e.upstreamId);
    } else {
      insertId.run(identityKey(e), proxyJson, id, 'proxy', at, e.provider, e.client, e.upstreamId);
      insertId.run(`client-log:c-${e.requestId}`, clientJson, id, 'client-log', at, e.provider, e.client, e.upstreamId);
    }
  };
  const forced = stream({ at, requestId: 'forced-distinct', upstreamId: 'u-forced', inputTokens: 999_999, outputTokens: 250, latencyMs: 3_000, ttftMs: 1_000 });
  db.transaction(() => {
    seedPair(forced, true, highTotal);
    for (let i = 0; i < peerCount; i++) {
      const inHigh = i < peerCount / 2;
      seedPair(stream({ at, requestId: `lat-${i}`, upstreamId: `u-lat-${i}`, latencyMs: 2_000 + i }), allClientFirst || inHigh, inHigh ? highTotal : baseTotal);
    }
    for (const t of [highTotal, baseTotal]) {
      db.prepare('INSERT INTO activity_totals (key, total) VALUES (?, ?)').run(storedTotalKey(t), JSON.stringify({ ...t, decodeCount: 0, decodeMs: 0, decodeTokens: 0 }));
    }
    db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  })();
  const file = db.name;
  db.close();
  setDb(openActivityDb(file, key));
  expect(proxyTotals().find((t) => t.reasoningEffort === 'high')).toMatchObject({ decodeCount: 1, decodeMs: 2_000, decodeTokens: 250 });
  expect(identityEvent(identity(forced)).reasoningEffort).toBe('high');
});

it('treats pruned matched peers with missing effort as unresolved so a retained no-effort stream is not miscredited to high', () => {
  const at = new Date().toISOString();
  const prunedProxy = stream({ at, requestId: 'pruned-high', upstreamId: 'u-pruned-high' });
  const prunedClient = stream({ at, requestId: 'pruned-high-c', upstreamId: 'u-pruned-high', source: 'client-log', ...mergeMetadata });
  const keptProxy = stream({ at, requestId: 'kept-base', upstreamId: 'u-kept-base' });
  const keptClient = stream({ at, requestId: 'kept-base-c', upstreamId: 'u-kept-base', source: 'client-log', ...mergeMetadata });
  const log = new ActivityLog({ activityDb: db.name, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  try {
    log.append(prunedClient);
    log.append(prunedProxy);
    log.append(keptProxy);
    log.append(keptClient);
  } finally { log.close(); }
  // Prune only the historical high-effort request row while keeping its matched identity (e.g. after a timezone boundary shift).
  db.prepare('DELETE FROM requests WHERE id = ?').run(identity(prunedProxy).row_id);
  db.prepare("UPDATE usage_identities SET event = json_remove(event, '$.reasoningEffort') WHERE key = ?").run(identityKey(prunedProxy));
  db.exec(`UPDATE usage_identities SET event = ${withoutDecode('event')}; UPDATE activity_totals SET total = ${withoutDecode('total')};`);
  db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  const file = db.name;
  db.close();
  setDb(openActivityDb(file, key));
  expect(proxyTotals().find((t) => t.reasoningEffort === mergeMetadata.reasoningEffort)).toMatchObject({ decodeCount: 0, decodeMs: 0, decodeTokens: 0 });
  expect(identityEvent(identity(keptProxy)).reasoningEffort).toBeUndefined();
});
