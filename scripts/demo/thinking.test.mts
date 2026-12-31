import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { generate } from './fixtures.mts';
import { startDemoProxy, thinkingDemoEvents } from './server.mts';
import { ActivityLog } from '../../src/main/activityStore';
import { parseActivityEvent } from '../../src/main/sse';
import { ThinkingTestRunner } from '../../src/main/thinkingTestRunner';
import type { CapturePage } from '../../src/shared/archive';

const demoTime = (time: string) => Date.parse(`2026-12-29T${time}:00Z`);
const DEMO_NOW = demoTime('03:35');
afterEach(() => { vi.useRealTimers(); });

const hourly = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, '0')}:00`);
const reportedFailures = ['03:32', '03:35', '03:39', '03:46', '03:52', '04:22', '04:38', '06:55', '07:01'];
it.each([...hourly, ...reportedFailures])('captures only standalone demo turns at %s UTC', time => {
  const { events } = generate(demoTime(time));
  const selected = thinkingDemoEvents(events);
  expect(selected.length).toBeGreaterThan(0);
  expect(selected).not.toContain(events.at(-1));
  const keys = new Set(selected.map(e => e.turn_key));
  expect(events.filter(e => keys.has(e.turn_key))).toHaveLength(keys.size);
});

it.each(['reply', 'completion', 'contextual'] as const)('runs a captured demo turn through %s grading and persistence without real providers', async assessment => {
  vi.setSystemTime(DEMO_NOW);
  const data = generate(DEMO_NOW), server = await startDemoProxy(data);
  const dir = mkdtempSync(path.join(tmpdir(), 'thinking-demo-'));
  const log = new ActivityLog({ activityDb: path.join(dir, 'activity.db'), legacyActivityDir: path.join(dir, 'absent'), databaseKey: 'ab'.repeat(32), retentionDays: 30 });
  try {
    const management = `${server.endpoint}/v8/management`;
    await fetch(`${management}/observability/captures/lease`, { method: 'PUT', body: JSON.stringify({ enabled: true }) });
    const captures: CapturePage = { version: 1, epoch: '', dropped: 0, records: [] };
    for (;;) {
      const page = await (await fetch(`${management}/observability/captures?after=${captures.records.at(-1)?.sequence ?? 0}`)).json() as CapturePage;
      captures.epoch = page.epoch; if (!page.records.length) break; captures.records.push(...page.records);
    }
    const complete = captures.records.filter((r) => r.state === 'complete'); expect(complete.length).toBeGreaterThan(0);
    const ids = new Set(complete.map((r) => r.traceId));
    const events = data.events.filter((e) => ids.has(`demo-inbound-${e.request_id}`)).map((e) => parseActivityEvent(JSON.stringify({ ...e, trace_id: `demo-inbound-${e.request_id}` }))!);
    for (const e of events) { log.append(e); log.archiveObserve(e); }
    log.archivePolicy({ captureBodies: true, retentionDays: 7, maxBytes: 1024 * 1024 }); for (const record of captures.records) log.archiveIngest({ ...captures, records: [record] });
    const first = events.find(e => e.reasoningEffort === 'high')!, setting = { provider: first.provider, model: first.effectiveModel ?? first.model, effort: first.reasoningEffort! };
    const prepared = await log.thinkingTestPrepare({ assessment, query: { from: 0, to: DEMO_NOW, scope: { accounts: null, clients: null } }, setting, alternatives: [{ ...setting, effort: 'low' }, { ...setting, model: 'claude-haiku-5-5' }], turns: 10 });
    expect(prepared.samples.length).toBeGreaterThan(0);
    // The runner saves once, when the test ends: wait on that, not a poll.
    let saved!: () => void;
    const ended = new Promise<void>((resolve) => { saved = resolve; });
    const runner = new ThinkingTestRunner(() => ({ endpoint: server.endpoint, clientApiKey: 'synthetic' }), async (test) => { log.thinkingTestSave(test); saved(); });
    let plan = runner.prepare(prepared);
    if (assessment === 'contextual') {
      expect(plan.contexts?.[0]?.messages).toHaveLength(2);
      plan = await runner.prepareContext(plan.id, prepared.samples.map((_, index) => ({ index, start: 0 })));
      runner.start(plan.id, { criteria: plan.checks!.map(c => c.criteria), save: false });
    } else runner.start(plan.id);
    await ended;
    const finished = runner.status(plan.id);
    expect(finished.state).toBe('complete'); expect(finished.results[0]!.errors).toBe(0); expect(finished.done).toBe(finished.total);
    expect(finished.results).toHaveLength(3);
    if (assessment !== 'reply') {
      const [stored] = Object.values(log.thinkingTests());
      expect(stored?.tasks?.[0]).toEqual({ category: 'Debugging', status: 'ready' });
      expect(JSON.stringify(stored)).not.toContain('Report the inspection result.');
    } else expect(finished.tasks).toBeUndefined();
    expect(finished.results[2]!.costUsd).toBeLessThan(finished.results[0]!.costUsd!);
    expect(finished.results.every(r => r.graded === prepared.samples.length && r.costUsd! > 0)).toBe(true);
    expect(Object.keys(runner.replies(finished.id, 0)!.replies)).toHaveLength(3);
    expect(finished.costUsd).toBeGreaterThan(0); expect(Object.values(log.thinkingTests())).toHaveLength(1);
  } finally { log.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); }
});
