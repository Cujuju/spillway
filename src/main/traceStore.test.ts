import { expect, it, vi } from 'vitest';
import { TRACE_PAGE_SIZE, type TraceAttemptQuery } from '@shared/sessionTrace';
import { parseOutputTiming } from '@shared/outputTiming';
import { installCatalogPrices } from '@shared/modelPrices';
import { ActivityLog } from './activityStore';
import { TraceStore } from './traceStore';
import { at, event, logs, query, sequence, setup } from './traceStore.fixture';

it('reuses the local trace graph across pages and sorts, but only for unchanged observations', () => {
  const { log, config, observe } = setup();
  for (let i = 0; i <= TRACE_PAGE_SIZE; i++) observe(event({ sessionId: `session-${i}`, failed: i % 2 === 0 }));
  const future = new Date(Date.parse(query.to!) + 1).toISOString();
  observe(event({ at: future, sessionId: 'next' }));
  const reader = new ActivityLog({ ...config, readonly: true });
  logs.unshift(reader);
  const read = TraceStore.localReader(() => reader.db);
  const prepare = vi.spyOn(reader.db, 'prepare');
  const first = read(query);
  const statement = prepare.mock.results[prepare.mock.calls.findIndex(([sql]) => sql.includes("'activity' AS origin"))]!.value;
  const scan = vi.spyOn(statement, 'all');
  expect(first).toEqual(log.traceQuery(query));
  const page = { ...query, before: first.next! };
  expect(read(page)).toEqual(log.traceQuery(page));
  const recent = { ...query, sort: 'recent' as const };
  expect(read(recent)).toEqual(log.traceQuery(recent));
  expect(scan).not.toHaveBeenCalled();
  for (const filter of [{ text: 'session-1' }, { nodeId: 'session:session-2' }, { parentSessionId: 'session-3' }]) {
    expect(read({ ...query, ...filter })).toEqual(log.traceQuery({ ...query, ...filter }));
  }
  const later = { ...query, to: future };
  expect(read(later).total).toBe(first.total + 1);
  expect(read(query)).toEqual(first);
  observe(event({ sessionId: 'appended' }));
  expect(read(query)).toEqual(log.traceQuery(query));
  expect(read(query).total).toBe(first.total + 1);
  log.db.exec('DELETE FROM archive_attempts; DELETE FROM requests');
  expect(read(query).nodes).toEqual([]);
});

it('includes newly in-range archive attempts and refreshes coverage bounds even without writes', () => {
  const { log, config, observe } = setup();
  const next = (ms: number) => ({ ...query, to: new Date(Date.parse(query.to!) + ms).toISOString() });
  observe(event({ at: next(2).to }));
  log.db.exec('DELETE FROM requests');
  const reader = new ActivityLog({ ...config, readonly: true });
  logs.unshift(reader);
  const read = TraceStore.localReader(() => reader.db);
  expect(read(query).nodes).toEqual([]);
  expect(read(next(1))).toEqual(log.traceQuery(next(1)));
  expect(read(next(2)).nodes).toHaveLength(1);
});

it('separates sources, start times and reopened connections, and never caches same-connection writes', () => {
  const { log, config, observe } = setup();
  observe(event());
  log.importEvents([{ ...event({ source: 'client-log', sessionId: 'local' }), costUsd: 7, uncachedCostUsd: 8 }]);
  const reader = new ActivityLog({ ...config, readonly: true });
  logs.unshift(reader);
  const read = TraceStore.localReader(() => reader.db);
  expect(read(query).total).toBe(1);
  expect(read({ ...query, source: 'all' }).total).toBe(2);
  expect(read({ ...query, source: 'all', from: query.to }).total).toBe(0);
  expect(read(query).total).toBe(1);
  reader.close();
  const same = TraceStore.localReader(() => log.db);
  expect(same(query).total).toBe(1);
  observe(event({ sessionId: 'new' }));
  expect(same(query).total).toBe(2);
  expect(read(query)).toEqual(log.traceQuery(query));
});

it('matches the projected trace fields for legacy, malformed, oversized and Unicode request metadata', () => {
  const { log, config, observe } = setup();
  const reader = new ActivityLog({ ...config, readonly: true });
  logs.unshift(reader);
  const read = TraceStore.localReader(() => reader.db);
  for (const patch of [
    { sessionId: '🧪'.repeat(512), failed: 1, stream: 'true', latencyMs: '10' },
    { sessionId: '🧪'.repeat(513), outputTokens: false, model: ['model'] },
    { sessionId: 'legacy', cacheWriteTokens: null, error: 'unrelated detail' },
    { sessionId: 'oversized', error: 'unrelated detail'.repeat(1000) },
    { sessionId: 'embedded\0null', cacheWriteTokens: '100' },
  ]) {
    const e = observe(event());
    log.db.prepare("UPDATE requests SET event=json_patch(event,?) WHERE json_extract(event,'$.requestId')=?").run(JSON.stringify(patch), e.requestId);
  }
  expect(read(query)).toEqual(log.traceQuery(query));
  expect(JSON.stringify(read(query))).not.toContain('unrelated detail');
  log.db.exec('DELETE FROM requests');
  expect(read(query)).toEqual(log.traceQuery(query));
});

it('invalidates the graph after a price change without any database writes', () => {
  const { log, config, observe } = setup();
  const model = 'catalog-only-trace-model';
  observe(event({ model, effectiveModel: null }));
  log.db.exec('DELETE FROM usage_identities');
  const reader = new ActivityLog({ ...config, readonly: true });
  logs.unshift(reader);
  const read = TraceStore.localReader(() => reader.db);
  expect(read(query).nodes[0]!.metrics.costUsd).toBeNull();
  try {
    installCatalogPrices({ [model]: [{ from: null, rates: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1, cacheWriteLong: 1 } }] });
    expect(read(query).nodes[0]!.metrics.costUsd).toBeGreaterThan(0);
  } finally { installCatalogPrices({}); }
});

it('preserves streaming flags and decode metrics across Activity expiry through a read-only WAL connection', () => {
  const { config, observe, edit } = setup();
  const e = observe(event({ stream: true, outputTokens: 12, latencyMs: 580, ttftMs: 500 }));
  const outputTiming = parseOutputTiming({ version: 1, status: 'measured', interval_token_basis: 'cumulative_usage_delta',
    first_output_ms: 550, last_output_ms: 570, interval_tokens: 8 });
  const measured = observe(event({ stream: true, outputTokens: 12, latencyMs: 580, ttftMs: 500, outputTiming }));
  const nonStreamed = observe(event({ stream: false, outputTokens: 120, latencyMs: 750, ttftMs: 250 }));
  const reader = new ActivityLog({ ...config, readonly: true });
  logs.unshift(reader);
  const nodeId = `session:${e.sessionId}`;
  const metrics = { decodeCount: 1, decodeMs: 80, decodeTokens: 12, measuredDecodeCount: 1, measuredDecodeMs: 20, measuredDecodeTokens: 8 };
  expect(reader.traceQuery(query).nodes[0]).toMatchObject({ id: nodeId, metrics });
  expect(reader.traceAttempts({ ...query, nodeId }).attempts).toEqual(expect.arrayContaining([
    expect.objectContaining({ traceId: e.traceId, stream: true }),
    expect.objectContaining({ traceId: measured.traceId, outputTiming }),
    expect.objectContaining({ traceId: nonStreamed.traceId, stream: false }),
  ]));
  const legacy = observe(event({ stream: true }));
  edit((db) => {
    db.prepare("UPDATE archive_attempts SET detail=json_remove(detail,'$.provenance.stream') WHERE trace_id=?").run(legacy.traceId);
    db.exec('DELETE FROM requests');
  });
  const archived = reader.traceAttempts({ ...query, nodeId }).attempts;
  expect(archived.find((a) => a.traceId === e.traceId)?.stream).toBe(true);
  expect(archived.find((a) => a.traceId === measured.traceId)?.outputTiming).toEqual(outputTiming);
  expect(archived.find((a) => a.traceId === nonStreamed.traceId)?.stream).toBe(false);
  expect(archived.find((a) => a.traceId === legacy.traceId)?.stream).toBeNull();
  expect(reader.traceQuery(query).nodes[0]).toMatchObject({ id: nodeId, archiveOnly: 4, metrics });
});

it('expires retained archive bodies on maintenance without trace reads pruning them', () => {
  const { log, observe } = setup();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const retentionDays = 7;
    log.archivePolicy({ captureBodies: true, retentionDays, maxBytes: 100 * 1024 * 1024 });
    const e = observe(event());
    log.archiveIngest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [{
      id: 'capture', traceId: e.traceId!, epoch: 'epoch-a', sequence: 1, startedAt: at,
      method: 'POST', path: '/v1/messages', status: 200, state: 'complete', reason: '', request: '{"prompt":"needle"}', response: '',
      requestType: 'application/json', responseType: '', requestEncoding: '', responseEncoding: '',
    }] });
    const nodeId = `session:${e.sessionId}`;
    const search = { ...query, text: 'needle' };
    vi.setSystemTime(Date.now() + retentionDays * 86_400_000);
    expect(log.traceQuery(search).nodes).toHaveLength(1);
    expect(log.traceAttempts({ ...query, nodeId }).attempts[0]?.captureState).toBe('complete');
    log.archivePrune();
    expect(log.traceQuery(search).nodes).toHaveLength(0);
    expect(log.traceAttempts({ ...query, nodeId }).attempts[0]?.captureState).toBe('expired');
  } finally { vi.useRealTimers(); }
});

it('counts retries once, keeps own usage separate from parents, and preserves account moves and transport', () => {
  const { log, observe } = setup();
  const parent = observe(event({ sessionId: 'claude:main', traceId: 'full-parent', selectionId: 'selection-parent' }));
  const child = observe(event({ sessionId: 'claude:main:agent:review', parentSessionId: parent.sessionId,
    traceId: 'full-child', selectionId: 'selection-retry', failed: true, statusCode: 429, outputTokens: 0 }));
  observe(event({ sessionId: child.sessionId, parentSessionId: parent.sessionId, traceId: child.traceId,
    selectionId: child.selectionId, authIndex: 'account-b', downstreamTransport: 'websocket', upstreamTransport: 'websocket+http', transportFallbackReason: 'websocket_upgrade_426' }));
  observe(child); observe(parent);
  const page = log.traceQuery(query);
  expect(page.nodes).toHaveLength(2);
  const node = page.nodes.find((n) => n.sessionId === child.sessionId)!;
  expect(node).toMatchObject({ kind: 'subagent', exchanges: 1, parents: [{ sessionId: parent.sessionId, observed: true, cycle: false, kind: 'subagent' }],
    metrics: { attempts: 2, failed: 1, accountMoves: 1, usageKnown: 2, latencyCount: 1, ttftCount: 1 } });
  expect(page.nodes.find((n) => n.sessionId === parent.sessionId)?.metrics.attempts).toBe(1);
  expect(page.nodes.reduce((sum, n) => sum + n.metrics.costUsd!, 0)).toBeCloseTo(log.totalsList().reduce((sum, n) => sum + n.costUsd, 0));
  const attempts = log.traceAttempts({ ...query, nodeId: node.id }).attempts;
  expect(attempts).toHaveLength(2);
  expect(attempts.find((a) => a.authIndex === 'account-b')).toMatchObject({ movedFrom: 'account-a', downstreamTransport: 'websocket', upstreamTransport: 'websocket+http', transportFallbackReason: 'websocket_upgrade_426' });
  expect(JSON.stringify(page)).not.toContain('requestType');
});

it('uses canonical reconciliation for imported/proxy usage in either arrival order and on replay', () => {
  for (const proxyFirst of [false, true]) {
    const { log, observe } = setup();
    const proxy = event({ upstreamId: `response-${sequence}`, model: 'claude-opus-5-5', effectiveModel: null });
    const local = { ...proxy, source: 'client-log' as const, requestId: `client-${sequence}`, traceId: null, authIndex: null, latencyMs: null };
    if (proxyFirst) { observe(proxy); log.importEvents([local, local]); }
    else { log.importEvents([local, local]); observe(proxy); }
    observe(proxy);
    expect(log.traceQuery({ ...query, source: 'all' }).nodes[0]?.metrics).toMatchObject({ attempts: 1, proxyAttempts: 1, importedAttempts: 0 });
    expect(log.traceAttempts({ ...query, source: 'all', nodeId: 'session:claude:main' }).attempts).toHaveLength(1);
  }
});

it('preserves recorded cost, unpriced models and absent transport; client-log timing stays out of node timing', () => {
  const { log } = setup();
  log.importEvents([{ ...event({ source: 'client-log', requestId: 'imported', effectiveModel: null, latencyMs: 999, ttftMs: 999 }), costUsd: 7, uncachedCostUsd: 8 }]);
  log.append(event({ model: 'unpriced-model', effectiveModel: null, sessionId: 'claude:unknown-price' }));
  const nodes = log.traceQuery({ ...query, source: 'all' }).nodes;
  expect(nodes.find((n) => n.sessionId === 'claude:main')?.metrics).toMatchObject({ costUsd: 7, importedAttempts: 1, latencyCount: 0, latencySumMs: 0, ttftCount: 0, ttftSumMs: 0 });
  expect(nodes.find((n) => n.sessionId === 'claude:unknown-price')?.metrics).toMatchObject({ costUsd: null, unpriced: 1 });
  expect(log.traceAttempts({ ...query, source: 'all', nodeId: 'session:claude:main' }).attempts[0]).toMatchObject({ downstreamTransport: null, upstreamTransport: null, latencyMs: 999, ttftMs: 999, costUsd: 7 });
});

it('normalizes legacy absent cache writes and preserves exact retained-ledger cost independently of missing token fields', () => {
  const { log, observe, edit } = setup();
  observe(event());
  edit((db) => {
    db.exec("UPDATE requests SET event=json_remove(event,'$.cacheWriteTokens')");
    db.exec("UPDATE usage_identities SET event=json_set(event,'$.costUsd',0.42)");
  });
  expect(log.traceQuery(query).nodes[0]?.metrics).toMatchObject({ usageKnown: 1, missingUsage: 0, costUsd: 0.42 });
  expect(log.traceAttempts({ ...query, nodeId: 'session:claude:main' }).attempts[0]?.tokens?.cacheWriteTokens).toBe(0);
  edit((db) => db.exec("UPDATE requests SET event=json_remove(event,'$.inputTokens')"));
  expect(log.traceQuery(query).nodes[0]?.metrics).toMatchObject({ usageKnown: 0, missingUsage: 1, tokens: null, costUsd: 0.42 });
});

it('keeps archive-only links attributed from their exact identity and ledger row, and unknown without one', () => {
  const { log, observe, edit } = setup();
  const a = observe(event({ sessionId: 'claude:retained', authIndex: 'account-b' }));
  const before = log.traceAttempts({ ...query, nodeId: `session:${a.sessionId}` }).attempts[0]!;
  edit((db) => db.exec('DELETE FROM requests'));
  const nodeId = `session:${a.sessionId}`;
  expect(log.traceAttempts({ ...query, nodeId }).attempts[0]).toMatchObject({ origin: 'archive', authIndex: 'account-b', tokens: before.tokens, costUsd: before.costUsd });
  expect(log.traceQuery(query).nodes[0]?.metrics).toMatchObject({ usageKnown: 1, missingUsage: 0, costUsd: before.costUsd });
  edit((db) => db.exec("UPDATE usage_identities SET event=json_remove(event,'$.cacheWriteTokens')"));
  expect(log.traceAttempts({ ...query, nodeId }).attempts[0]?.tokens).toEqual({ ...before.tokens, cacheWriteTokens: 0 });
  // Legacy links lack provenance; the ledger's provider keeps Claude's separate cache reads in the total.
  edit((db) => db.exec("UPDATE archive_attempts SET detail=json_remove(detail,'$.provenance')"));
  const { inputTokens, cachedTokens, outputTokens } = before.tokens!;
  expect(log.traceQuery(query).nodes[0]).toMatchObject({ id: `trace:${a.traceId}`, metrics: { tokens: inputTokens + cachedTokens + outputTokens } });
  edit((db) => db.exec('DELETE FROM usage_identities'));
  expect(log.traceAttempts({ ...query, nodeId: `trace:${a.traceId}` }).attempts[0]).toMatchObject({ authIndex: 'account-b', tokens: null, costUsd: null });
});

it('keeps retained-provenance-only parents navigable without a ledger row or silent summary attribution', () => {
  const { log, observe, edit } = setup();
  const child = observe(event({ sessionId: 'codex:fork-child', parentSessionId: 'codex:parent', reasoningEffort: 'medium',
    upstreamTransport: 'websocket', failed: false }));
  const parent = observe(event({ sessionId: 'codex:parent', traceId: 'full-archived-parent' }));
  const legacy = observe(event({ sessionId: 'claude:legacy-summary', traceId: 'full-legacy-trace' }));
  edit((db) => {
    // Keep the provenance and legacy fixtures explicit across archive schema additions.
    for (const e of [child, parent]) db.prepare("UPDATE archive_attempts SET detail=json_set(detail,'$.provenance',json(?)) WHERE json_extract(detail,'$.requestId')=?")
      .run(JSON.stringify({ ...e, source: 'proxy' }), e.requestId);
    db.prepare("UPDATE archive_attempts SET detail=json_remove(detail,'$.provenance') WHERE json_extract(detail,'$.requestId')=?").run(legacy.requestId);
    db.exec('DELETE FROM requests; DELETE FROM usage_identities');
  });
  const nodes = log.traceQuery(query).nodes;
  const node = nodes.find((n) => n.sessionId === child.sessionId)!;
  expect(node).toMatchObject({ kind: 'session', archiveOnly: 1, parents: [{ sessionId: parent.sessionId, observed: true, kind: 'unknown' }], metrics: { costUsd: null, tokens: null, missingUsage: 1, usageKnown: 0 } });
  expect(nodes.some((n) => n.sessionId === legacy.sessionId)).toBe(false);
  expect(nodes.find((n) => n.id === `trace:${legacy.traceId}`)?.kind).toBe('unassigned');
  const attempts = log.traceAttempts({ ...query, nodeId: node.id }).attempts;
  expect(attempts[0]).toMatchObject({ origin: 'archive', parentSessionId: parent.sessionId, reasoningEffort: 'medium', upstreamTransport: 'websocket', tokens: null, costUsd: null, authIndex: 'account-a' });
  expect(log.traceQuery({ ...query, parentSessionId: parent.sessionId! }).nodes.map((n) => n.id)).toEqual([node.id]);
});

it('reopens and queries malformed archive links without failing trace indexes or losing valid entries', () => {
  const { log, observe, edit } = setup();
  const bad = observe(event({ sessionId: 'claude:bad-link' }));
  const good = observe(event({ sessionId: 'claude:good-link' }));
  edit((db) => {
    db.exec('DELETE FROM requests');
    db.prepare('UPDATE archive_attempts SET detail=? WHERE trace_id=?').run('{broken', bad.traceId);
    db.exec('DROP INDEX archive_attempt_time; DROP INDEX archive_attempt_session');
  });
  expect(log.traceQuery(query).nodes.map((node) => node.sessionId)).toEqual([good.sessionId]);
  expect(log.traceAttempts({ ...query, nodeId: `session:${bad.sessionId}` }).attempts).toEqual([]);
  edit((db) => expect(db.prepare('SELECT count(*) AS n FROM archive_entries').get()).toEqual({ n: 2 }));
});

it('ignores malformed or non-proxy archive provenance, never borrowing an entry summary parent/session', () => {
  const { log, observe, edit } = setup();
  const a = observe(event());
  edit((db) => {
    db.exec('DELETE FROM requests; DELETE FROM usage_identities');
    db.prepare("UPDATE archive_attempts SET detail=json_set(detail,'$.provenance',json(?))").run(JSON.stringify({ source: 'client-log', sessionId: 'invented', parentSessionId: 'invented-parent', failed: 'false' }));
  });
  expect(log.traceQuery(query).nodes[0]).toMatchObject({ id: `trace:${a.traceId}`, sessionId: null, parents: [], metrics: { unknownOutcomes: 1, missingUsage: 1 } });
  expect(log.traceAttempts({ ...query, nodeId: `trace:${a.traceId}` }).attempts).toHaveLength(1);
  edit((db) => db.exec("UPDATE archive_attempts SET identity='invalid-json'"));
  expect(log.traceQuery(query)).toMatchObject({ nodes: [], coverage: { rejected: 1 } });
});

it('keeps unassigned-node attempts consistent with normalized empty/oversized/non-string sessions', () => {
  const { log, observe, edit } = setup();
  const examples = ['', 'x'.repeat(513), 42, '🧪'.repeat(513)];
  const events = examples.map((_, i) => observe(event({ sessionId: `temporary-${i}` })));
  edit((db) => {
    for (let i = 0; i < events.length; i++) db.prepare("UPDATE requests SET event=json_set(event,'$.sessionId',json(?)) WHERE json_extract(event,'$.requestId')=?").run(JSON.stringify(examples[i]), events[i]!.requestId);
  });
  const nodes = log.traceQuery(query).nodes;
  expect(nodes).toHaveLength(examples.length);
  for (const node of nodes) {
    expect(node.kind).toBe('unassigned');
    expect(log.traceAttempts({ ...query, nodeId: node.id }).attempts).toHaveLength(node.metrics.attempts);
  }
  expect(() => log.traceAttempts(undefined as unknown as TraceAttemptQuery)).toThrow('Trace node is required');
  expect(() => log.traceAttempts({} as TraceAttemptQuery)).toThrow('Trace node is required');
});
