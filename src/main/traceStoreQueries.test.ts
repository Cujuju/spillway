import { expect, it, vi } from 'vitest';
import { TRACE_ATTEMPT_PAGE_SIZE, TRACE_PAGE_SIZE, TRACE_SCAN_LIMIT } from '@shared/sessionTrace';
import type { CaptureRecord } from '@shared/archive';
import { queryPlan, traceActivitySql } from './activitySql.fixture';
import { TraceStore } from './traceStore';
import { at, event, setup, query } from './traceStore.fixture';

vi.mock('@shared/sessionTrace', async (original) => ({
  ...await original<typeof import('@shared/sessionTrace')>(),
  TRACE_ATTEMPT_PAGE_SIZE: 4, TRACE_PAGE_SIZE: 3, TRACE_SCAN_LIMIT: 16,
}));

it('pages stable attempt tuples and ranked nodes after cursor-row deletion, binding cursors to their query', () => {
  const { log, observe, edit } = setup();
  for (let i = 0; i < TRACE_ATTEMPT_PAGE_SIZE + 3; i++) observe(event({ requestId: `req_${String(i).padStart(3, '0')}` }));
  const first = log.traceAttempts({ ...query, nodeId: 'session:claude:main' });
  expect(first.attempts).toHaveLength(TRACE_ATTEMPT_PAGE_SIZE); expect(first.more).toBe(true);
  const last = first.attempts.at(-1)!;
  edit((db) => { db.prepare("DELETE FROM requests WHERE json_extract(event,'$.requestId')=?").run(last.requestId); db.prepare("DELETE FROM archive_attempts WHERE json_extract(detail,'$.requestId')=?").run(last.requestId); });
  const second = log.traceAttempts({ ...query, nodeId: 'session:claude:main', before: first.next! });
  expect(second.attempts).toHaveLength(3);
  expect(new Set([...first.attempts, ...second.attempts].map((a) => a.id)).size).toBe(TRACE_ATTEMPT_PAGE_SIZE + 3);
  expect(() => log.traceAttempts({ ...query, nodeId: 'session:other', before: first.next! })).toThrow('does not match');
  for (let i = 0; i < TRACE_PAGE_SIZE + 2; i++) observe(event({ sessionId: `codex:session-${i}`, inputTokens: i + 1 }));
  const page = log.traceQuery(query);
  const lastNode = page.nodes.at(-1)!;
  edit((db) => {
    db.prepare("DELETE FROM requests WHERE json_extract(event,'$.sessionId')=?").run(lastNode.sessionId);
    // These base archive links have no provenance, so their fallback nodes are unassigned.
    db.prepare('DELETE FROM archive_attempts WHERE trace_id IN (SELECT trace_id FROM archive_entries WHERE session_id=?)').run(lastNode.sessionId);
  });
  const tail = log.traceQuery({ ...query, before: page.next! });
  expect(page.nodes).toHaveLength(TRACE_PAGE_SIZE); expect(tail.nodes.length).toBeGreaterThan(0);
  expect(page.total).toBe(page.nodes.length + tail.nodes.length); expect(tail.total).toBe(page.total - 1);
  expect(new Set([...page.nodes, ...tail.nodes].map((n) => n.id)).size).toBe(page.nodes.length + tail.nodes.length);
  expect(() => log.traceQuery({ ...query, sort: 'recent', before: page.next! })).toThrow('does not match');
});

it('binds dates, source and text filters to cursors and preserves a default-range anchor', () => {
  const { log, observe } = setup();
  for (let i = 0; i < TRACE_PAGE_SIZE + 1; i++) observe(event({ sessionId: `codex:filter-${i}` }));
  const first = log.traceQuery({ text: 'filter', sort: 'recent' });
  expect(first.more).toBe(true);
  expect(log.traceQuery({ text: 'filter', sort: 'recent', before: first.next! }).nodes).toHaveLength(1);
  for (const patch of [{ from: new Date(Date.parse(first.coverage.from) + 1000).toISOString() }, { to: new Date(Date.parse(first.coverage.to) + 1000).toISOString() }, { source: 'all' as const }, { text: 'other' }, { parentSessionId: 'codex:parent' }]) {
    expect(() => log.traceQuery({ text: 'filter', sort: 'recent', ...patch, before: first.next! })).toThrow('does not match');
  }
});

it('direct-child filtering retains all own attempts, including observations without parent evidence', () => {
  const { log, observe } = setup();
  observe(event({ sessionId: 'codex:child', parentSessionId: 'codex:parent' }));
  observe(event({ sessionId: 'codex:child', parentSessionId: null }));
  observe(event({ sessionId: 'codex:other', parentSessionId: 'codex:elsewhere' }));
  const page = log.traceQuery({ ...query, parentSessionId: 'codex:parent' });
  expect(page.nodes).toHaveLength(1);
  expect(page.nodes[0]).toMatchObject({ sessionId: 'codex:child', metrics: { attempts: 2, usageKnown: 2 } });
});

it('bounds large reads and returns explicit partial coverage while exact node queries reach outside the sample', () => {
  const { log, edit, config } = setup();
  log.traceQuery(query);
  edit((db) => {
    db.transaction(() => {
      const stmt = db.prepare('INSERT INTO requests(day,failed,event) VALUES(?,?,?)');
      for (let i = 0; i < TRACE_SCAN_LIMIT + 2; i++) {
        const sessionId = i === 0 ? 'codex:oldest' : 'codex:recent';
        stmt.run(at.slice(0, 10), 0, JSON.stringify(event({ sessionId, at: new Date(Date.parse(at) + i).toISOString() })));
      }
    })();
    const { reads } = traceActivitySql(db, config.databaseKey, (traced) => {
      expect(new TraceStore(traced).query(query)).toMatchObject({ nodes: [{ sessionId: 'codex:recent' }], more: false, coverage: { limited: true, scanned: TRACE_SCAN_LIMIT } });
    });
    expect(reads).toHaveLength(2);
    // The proxy filter must not pull the read off its time order, which costs a sort of every proxy row.
    const plan = queryPlan(db, reads.find((statement) => statement.includes("'activity' AS origin"))!).join('\n');
    expect(plan).toContain('SEARCH requests USING INDEX requests_trace_time');
    expect(plan).not.toContain('TEMP B-TREE');
    for (const origin of ['activity', 'archive']) {
      const sql = reads.find((statement) => statement.includes(`'${origin}' AS origin`));
      expect.soft(Number(sql?.match(/\bLIMIT\s+(\S+)\s*$/i)?.[1]), origin).toBe(TRACE_SCAN_LIMIT + 1);
    }
  });
  expect(log.traceQuery({ ...query, nodeId: 'session:codex:oldest' }).nodes[0]?.sessionId).toBe('codex:oldest');
  expect(() => log.traceQuery({ from: 'bad' })).toThrow('date range');
  expect(() => log.traceQuery({ from: '2020-01-01', to: '2026-01-01' })).toThrow('90 days');
  expect(() => log.traceQuery({ before: '[]' })).toThrow('cursor');
});

it('accepts 90 local days across the end of daylight saving time, and pages them', () => {
  const { log, observe } = setup();
  // New York: from midnight at UTC-4 to a day's last millisecond at UTC-5.
  const range = { from: '2026-09-20T04:00:00.000Z', to: '2026-12-19T04:59:59.999Z', sort: 'recent' as const };
  for (let i = 0; i < TRACE_PAGE_SIZE + 1; i++) observe(event({ sessionId: `codex:dst-${i}`, at: '2026-11-05T12:00:00.000Z' }));
  const first = log.traceQuery(range);
  expect(first.nodes).toHaveLength(TRACE_PAGE_SIZE);
  expect(log.traceQuery({ sort: 'recent', before: first.next! }).nodes).toHaveLength(1);
  expect(() => log.traceQuery({ ...range, to: '2026-12-19T05:00:00.001Z' })).toThrow('90 days');
});

it('returns no body text and labels compaction only from the captured endpoint, with capture state intact', () => {
  const { log, observe, edit } = setup();
  const a = observe(event());
  edit((db) => db.prepare("UPDATE archive_entries SET path='/backend-api/codex/responses/compact',status=200,state='partial',detail=? WHERE trace_id=?")
    .run(JSON.stringify({ request: 'private prompt', response: 'private tool call' }), a.traceId));
  const result = log.traceAttempts({ ...query, nodeId: 'session:claude:main' });
  expect(result.attempts[0]).toMatchObject({ compactionEndpoint: true, captureState: 'partial', failed: false });
  expect(JSON.stringify(result)).not.toContain('private');
  log.archiveClear();
  expect(log.traceAttempts({ ...query, nodeId: 'session:claude:main' }).attempts[0]?.captureState).toBe('unknown');
  log.clear(); expect(log.traceQuery(query).nodes).toEqual([]);
});

it('projects validated kinds from activity and retained archive provenance', () => {
  const { log, observe, edit } = setup();
  const a = observe(event({ sessionId: 'codex:fork', parentSessionId: 'codex:parent', sessionKind: 'fork' }));
  const nodeId = `session:${a.sessionId}`;
  expect(log.traceAttempts({ ...query, nodeId }).attempts[0]?.sessionKind).toBe('fork');
  edit((db) => db.exec('DELETE FROM requests'));
  expect(log.traceAttempts({ ...query, nodeId }).attempts[0]).toMatchObject({ origin: 'archive', sessionKind: 'fork' });
  edit((db) => db.exec("UPDATE archive_attempts SET detail=json_set(detail,'$.provenance.sessionKind','unsupported')"));
  expect(log.traceAttempts({ ...query, nodeId }).attempts[0]?.sessionKind).toBeNull();
});

it('matches recorded request and response text through the archive search, for observed exchanges only', () => {
  const { log, observe } = setup();
  log.archivePolicy({ captureBodies: true, retentionDays: 7, maxBytes: 100 * 1024 * 1024 });
  const hit = observe(event({ sessionId: 'claude:hit', traceId: 'full-body-hit' }));
  const miss = observe(event({ sessionId: 'claude:miss', traceId: 'full-body-miss' }));
  observe(event({ sessionId: 'claude:untraced', traceId: null }));
  const capture = (seq: number, traceId: string, request: string, response: string): CaptureRecord => ({ id: `capture-${seq}`, traceId, epoch: 'epoch-a', sequence: seq, startedAt: at,
    method: 'POST', path: '/v1/messages', status: 200, state: 'complete', reason: '', request, response,
    requestType: 'application/json', responseType: 'text/event-stream', requestEncoding: '', responseEncoding: '' });
  log.archiveIngest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [
    capture(1, hit.traceId!, '{"prompt":"find the needle"}', 'data: {"delta":{"text":"in the haystack"}}\n\n'),
    capture(2, miss.traceId!, '{"prompt":"only haystack"}', ''),
    // Recorded text with no observed attempt stays out of Traces.
    capture(3, 'full-body-orphan', '{"prompt":"needle"}', ''),
  ] });
  const ids = (text: string) => log.traceQuery({ ...query, text }).nodes.map((n) => n.id).sort();
  expect(ids('needle')).toEqual(['session:claude:hit']);
  expect(ids('haystack NEEDLE')).toEqual(['session:claude:hit']);
  expect(ids('haystack')).toEqual(['session:claude:hit', 'session:claude:miss']);
  expect(ids('needle absent')).toEqual([]);
  expect(ids('opus')).toHaveLength(3);
  log.archiveClear();
  expect(ids('needle')).toEqual([]);
});

it.each(['claude', 'codex'])('preserves %s tier and write lifetime in retained and archive fallback pricing', (provider) => {
  const { log, observe, edit } = setup();
  const e = observe(event({ provider, model: provider === 'claude' ? 'claude-opus-5-5' : 'gpt-6.1-sol',
    effectiveModel: null, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 1_000_000,
    cacheWrite1hTokens: 500_000, cacheWriteLongTokens: 500_000, tier: 'fast' }));
  const nodeId = `session:${e.sessionId}`;
  const expectedCost = provider === 'claude' ? 13 : 7.5;
  edit((db) => db.exec("UPDATE usage_identities SET event=json_remove(event,'$.costUsd')"));
  for (const origin of ['activity', 'archive']) {
    if (origin === 'archive') edit((db) => db.exec('DELETE FROM requests'));
    expect(log.traceAttempts({ ...query, nodeId }).attempts[0]).toMatchObject({ origin, costUsd: expectedCost,
      tokens: { cacheWrite1hTokens: 500_000, cacheWriteLongTokens: 500_000, tier: 'fast' } });
    expect(log.traceQuery(query).nodes[0]?.metrics.costUsd).toBeCloseTo(expectedCost);
  }
});
