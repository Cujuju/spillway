import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { emptyCounts, addEvent, localDay } from '@shared/activityCounts';
import { DEFAULT_ARCHIVE_POLICY } from '@shared/archive';
import type { ActivityEvent } from '@shared/types';

const dir = mkdtempSync(path.join(tmpdir(), 'spillway-accounting-'));
vi.mock('./paths', () => ({ appPaths: { activityDb: path.join(dir, 'activity.db'), legacyActivityDir: path.join(dir, 'legacy') } }));
vi.mock('./settingsStore', () => ({ getSecrets: () => ({ databaseKey: 'ab'.repeat(32) }), getSettings: () => ({ activity: { retentionDays: 30 } }) }));
const { activityLog } = await import('./activityLog');
const { parseClientLine } = await import('./clientLogParser');
afterAll(() => { activityLog.close(); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => activityLog.clear());
const totals = () => activityLog.totalsList().reduce((n, t) => n + t.requests, 0);
const at = new Date().toISOString();
const sampleUsage = (patch: Partial<ActivityEvent> = {}): ActivityEvent => ({
  at, requestId: 'p', source: 'proxy', upstreamId: null, selectionId: null, provider: 'claude', model: 'claude-opus-5-5',
  authIndex: 'a', stream: true, failed: false, statusCode: null, error: null, latencyMs: 0, ttftMs: null,
  inputTokens: 100, outputTokens: 30, cachedTokens: 20, cacheWriteTokens: 10, sessionId: 'claude:s', movedFrom: null,
  userAgent: null, client: 'claude-cli', ...patch,
});

it('reports committed accounting changes but not duplicate replay or checkpoint-only writes', () => {
  const e = sampleUsage({ source: 'client-log' });
  expect(activityLog.importBatch('feedback', 'first', [e])).toBe(true);
  expect(activityLog.importBatch('feedback', 'duplicate', [e])).toBe(false);
  expect(activityLog.importBatch('feedback', 'complete', [])).toBe(false);
  expect(activityLog.checkpoint('feedback')).toBe('complete');
  activityLog.close();
  expect(activityLog.checkpoint('feedback')).toBe('complete');
});

it('replaces preliminary Claude blocks with final usage across files, retention and restart', () => {
  const block = (output: number) => parseClientLine(JSON.stringify({ type: 'assistant', isSidechain: true,
    sessionId: 's', requestId: 'req', timestamp: at, message: { id: 'msg_stream', model: 'claude-opus-5-5',
      content: 'PRIVATE', usage: { input_tokens: 2, output_tokens: output, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 } } }), 'claude', {})!;
  activityLog.importBatch('parent', '1', [block(8)]);
  activityLog.close();
  activityLog.importBatch('subagent', '1', [block(324)]);
  activityLog.importBatch('fork', '1', [block(8), block(324)]);
  expect(totals()).toBe(1);
  const expected = emptyCounts(); addEvent(expected, block(324));
  expect(activityLog.totalsList().reduce((n, t) => n + t.outputTokens, 0)).toBe(324);
  expect(activityLog.totalsList().reduce((n, t) => n + t.costUsd, 0)).toBeCloseTo(expected.costUsd);
  expect(JSON.stringify(activityLog.day(localDay(Date.now())))).not.toContain('PRIVATE');
});

it('keeps Claude outcome signals when final usage replaces a preliminary block', () => {
  const context = {};
  const parse = (record: object) => parseClientLine(JSON.stringify(record), 'claude', context);
  const block = (id: string, stopReason: string, outputTokens: number, type: string) => parse({
    type: 'assistant', sessionId: 's', requestId: `req_${id}`, timestamp: at, message: {
      id, model: 'claude-opus-5-5', stop_reason: stopReason, content: [{ type }],
      usage: { input_tokens: 100, output_tokens: outputTokens },
    },
  })!;
  parse({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool_1', is_error: true }] } });
  parse({ type: 'user', message: { content: '[Request interrupted by user]' } });
  const first = block('msg_tools', 'tool_use', 8, 'thinking');
  const final = block('msg_tools', 'tool_use', 30, 'tool_use');
  const next = block('msg_next', 'end_turn', 12, 'text');
  const outcome = { source: 'client-log', stopReason: 'tool_use', toolErrors: 1, interrupted: true };
  expect(first.outcome).toEqual(outcome);
  activityLog.importBatch('transcript', 'complete', [first, final, next]);
  const rows = activityLog.day(localDay(Date.now()));
  expect(rows).toHaveLength(2);
  const stored = rows.find((e) => e.upstreamId === 'msg_tools');
  expect(stored?.outputTokens).toBe(30);
  expect(stored?.outcome).toEqual(outcome);
  expect(rows.find((e) => e.upstreamId === 'msg_next')?.outcome).toEqual({ source: 'client-log', stopReason: 'end_turn', toolErrors: 0, interrupted: false });
});

it.each([[true, null], [false, null], [true, 'end_turn'], [false, 'end_turn']] as const)(
  'merges Claude outcomes across files when observed signals arrive first: %s, other stop reason: %s',
  (observedFirst, otherStopReason) => {
    const observedContext = {};
    const parse = (record: object, context: Parameters<typeof parseClientLine>[2]) => parseClientLine(JSON.stringify(record), 'claude', context);
    parse({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true }] } }, observedContext);
    parse({ type: 'user', message: { content: '[Request interrupted by user]' } }, observedContext);
    const block = (stopReason: string | null, outputTokens: number, context: Parameters<typeof parseClientLine>[2]) => parse({
      type: 'assistant', sessionId: 's', requestId: 'req', timestamp: at,
      message: { id: 'msg_copy', model: 'claude-opus-5-5', stop_reason: stopReason, usage: { input_tokens: 100, output_tokens: outputTokens } },
    }, context)!;
    const observed = block('tool_use', 8, observedContext);
    const final = block(otherStopReason, 30, {});
    const [first, second] = observedFirst ? [observed, final] : [final, observed];
    activityLog.importBatch('first-file', 'complete', [first]);
    activityLog.importBatch('second-file', 'complete', [second]);
    expect(activityLog.day(localDay(Date.now()))).toMatchObject([{
      outputTokens: 30,
      outcome: { source: 'client-log', stopReason: observedFirst ? 'tool_use' : otherStopReason ?? 'tool_use', toolErrors: 1, interrupted: true },
    }]);
  },
);

it.each([true, false])(
  'keeps client outcomes on the matched proxy row and merges later copies (client first: %s)',
  (clientFirst) => {
    const sparse = sampleUsage({ requestId: 'local', source: 'client-log', authIndex: null, upstreamId: 'msg_match', outcome: { source: 'client-log', stopReason: null, toolErrors: 0, interrupted: false } });
    const proxy = sampleUsage({ upstreamId: 'msg_match' });
    const [first, second] = clientFirst ? [sparse, proxy] : [proxy, sparse];
    activityLog.append(first);
    activityLog.append(second);
    activityLog.append({ ...sparse, outcome: { source: 'client-log', stopReason: 'tool_use', toolErrors: 1, interrupted: true } });
    const rows = activityLog.day(localDay(Date.now()));
    expect(rows.map((e) => e.source)).toEqual(['proxy']);
    expect(rows[0]?.outcome).toEqual({ source: 'client-log', stopReason: 'tool_use', toolErrors: 1, interrupted: true });
  },
);

it('keeps the captured outcome when a late Claude transcript matches the proxy row', () => {
  const traceId = 'trace-match', upstreamId = 'msg_match';
  activityLog.append(sampleUsage({ traceId, upstreamId }));
  activityLog.archivePolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  activityLog.archiveIngest({ version: 1, epoch: 'capture-epoch', dropped: 0, records: [{
    id: 'capture-match', traceId, epoch: 'capture-epoch', sequence: 1, startedAt: at, method: 'POST', path: '/v1/messages', status: 200,
    state: 'complete', reason: '', request: '{}', response: '{"stop_reason":"end_turn"}',
    requestType: 'application/json', responseType: 'application/json', requestEncoding: '', responseEncoding: '',
  }] });
  const transcript = parseClientLine(JSON.stringify({ type: 'assistant', timestamp: at, sessionId: 's', requestId: 'local',
    message: { id: upstreamId, model: 'claude-opus-5-5', stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 30 } },
  }), 'claude', { pendingToolErrors: 1, pendingInterrupted: true })!;
  activityLog.importBatch('late-transcript', 'complete', [transcript]);
  expect(activityLog.day(localDay(Date.now()))).toMatchObject([{ source: 'proxy', outcome: { stopReason: 'end_turn', toolErrors: 0, interrupted: false } }]);
});

it('reconciles an existing client row when a late upstream ID joins an already stored proxy', () => {
  const local = sampleUsage({ at, requestId: 'local', source: 'client-log', authIndex: null, upstreamId: null });
  activityLog.append(local);
  const proxy = sampleUsage({ at, requestId: 'proxy', upstreamId: 'msg_late', inputTokens: 999 });
  activityLog.append(proxy);
  expect(totals()).toBe(2);
  activityLog.close();
  activityLog.append({ ...local, upstreamId: 'msg_late' });
  expect(totals()).toBe(1);
  expect(activityLog.day(localDay(Date.now())).map((e) => e.source)).toEqual(['proxy']);
  activityLog.append({ ...local, upstreamId: 'msg_late' });
  expect(totals()).toBe(1);
});

it('rolls back rows, totals and checkpoints together on a failed batch', () => {
  const e = sampleUsage({ at, requestId: 'rollback', source: 'client-log' });
  activityLog.importBatch('failed', 'warm', []);
  expect(activityLog.checkpoint('failed')).toBe('warm');
  expect(() => activityLog.importBatch('failed', '1', [e, null as unknown as ActivityEvent])).toThrow();
  expect(activityLog.checkpoint('failed')).toBe('warm');
  expect(totals()).toBe(0);
  expect(activityLog.day(localDay(Date.now()))).toHaveLength(0);
  activityLog.close();
  expect(activityLog.checkpoint('failed')).toBe('warm');
  activityLog.importBatch('failed', '1', [e]);
  expect(totals()).toBe(1);
});

it('keeps checkpoints and identities when requests expire', () => {
  const old = new Date(); old.setDate(old.getDate() - 40);
  const e = sampleUsage({ at: old.toISOString(), requestId: 'expired', source: 'client-log' });
  activityLog.importBatch('expired', 'complete', [e]);
  activityLog.prune(); activityLog.close();
  expect(activityLog.checkpoint('expired')).toBe('complete');
  activityLog.importBatch('expired', 'complete', [e]);
  expect(totals()).toBe(1);
  expect(activityLog.day(localDay(old.getTime()))).toHaveLength(0);
});

it.skipIf(!process.env.SPILLWAY_REVIEW_LOGS)('imports real logs read-only into a disposable database', async () => {
  const { clientLogFiles, clientLogRoots, importClientFile } = await import('./clientLogSync');
  let maxBatchMs = 0;
  const coverage: Record<string, { first: string; last: string; records: number }> = {};
  for (const root of clientLogRoots()) {
    const counts = coverage[root.provider] ??= { first: '', last: '', records: 0 };
    for await (const file of clientLogFiles(root.dir, root.provider)) {
      await importClientFile(file, root.provider, {
        checkpoint: (f) => activityLog.checkpoint(f),
        importBatch: (f, s, events) => {
          const start = performance.now();
          activityLog.importBatch(f, s, events);
          maxBatchMs = Math.max(maxBatchMs, performance.now() - start);
          for (const e of events) {
            counts.records++;
            if (!counts.first || e.at < counts.first) counts.first = e.at;
            if (!counts.last || e.at > counts.last) counts.last = e.at;
          }
        },
      });
    }
  }
  activityLog.prune();
  console.log(JSON.stringify({ coverage, requests: totals(), maxBatchMs }));
  expect(coverage.codex!.first.startsWith('2025-11')).toBe(true);
}, 600_000);
