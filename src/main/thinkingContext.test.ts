import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ThinkingTest } from '@shared/thinkingTest';
import { ActivityLog } from './activityStore';
import { DERIVE_CONTEXT, GRADE_CONTEXT } from './thinkingContext';
import type { ContextSnapshot } from './thinkingContextStore';
import { TEST_PLAN_TTL_MS, type PreparedTest } from './thinkingTestPlan';
import { ThinkingTestRunner } from './thinkingTestRunner';

const setting = { provider: 'claude', model: 'claude-sonnet-4-6', effort: 'high' };
const target = { endpoint: 'http://localhost:1234', clientApiKey: 'synthetic' };
const options = { criteria: ['Require two sentences.'], save: false };
const selections = [{ index: 0, start: 0 }];
const omitAll = [{ index: 0, start: 2 }];
function prepared(count = 1): PreparedTest {
  return {
    plan: { assessment: 'contextual', source: 'captures', mode: 'prompt', setting, alternatives: [{ ...setting, effort: 'low' }],
      id: crypto.randomUUID(), expiresAt: new Date(Date.now() + TEST_PLAN_TTL_MS).toISOString(), estimatedCostUsd: 1,
      sampled: [{ kind: 'change', turns: count }], eligibleTurns: count, replayableTurns: count, clickhouseTurns: 0, skipped: [] },
    samples: Array.from({ length: count }, (_, index) => ({
      turnAt: new Date().toISOString(), traceId: 'trace', kind: 'change', prompt: `Rewrite ${index} for private@example.org`, outputTokens: 25,
      context: { messages: [{ role: 'user', text: 'Omit me' }, { role: 'assistant', text: 'Draft for private@example.org' }], outcome: 'Accepted secret prose' },
    })), shares: { change: 1, long: 0, question: 0 },
  };
}

function reply(text: string) {
  return Response.json({ content: [{ type: 'text', text }], usage: { input_tokens: 5, output_tokens: 10 } });
}

const check = { status: 'ready', category: 'Writing', criteria: 'Preserve all facts.' };
function harness(statuses: string[] = []) {
  const saved = vi.fn(async (_test: ThinkingTest) => undefined);
  const pin = vi.fn(async (_id: string, _operation: string, _snapshot: ContextSnapshot) => undefined);
  const requests: { system?: string; messages: { role: string; content: string }[] }[] = [];
  const runner = new ThinkingTestRunner(() => target, saved, async (_, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    if (body.system === DERIVE_CONTEXT) return reply(JSON.stringify({ ...check, status: statuses.shift() ?? 'ready' }));
    if (body.system === GRADE_CONTEXT) return reply(JSON.stringify({ verdict: 'pass', reason: 'Private judgment' }));
    return reply('Fresh private answer');
  }, pin);
  return { runner, requests, saved, pin };
}

it('derives only selected tasks, isolates frozen checks from candidates, and accounts for preparation once', async () => {
  const { runner, requests, saved, pin } = harness();
  const first = runner.prepare(prepared(2));
  expect(requests).toHaveLength(0);
  expect(JSON.stringify(first)).not.toContain('private@');
  const preview = await runner.prepareContext(first.id, selections);
  expect(preview.id).not.toBe(first.id);
  expect(preview.estimatedCostUsd).toBeGreaterThan(0);
  expect(requests).toHaveLength(1);
  const messages = [{ role: 'user', text: 'Omit me' }, { role: 'assistant', text: 'Draft for •••@example.org' }];
  const prompt = 'Rewrite 0 for •••@example.org';
  expect(JSON.parse(requests[0]!.messages[0]!.content)).toEqual({ messages, prompt, outcome: 'Accepted secret prose' });
  expect(preview.contexts).toEqual([{ messages, outcome: '' }]);
  expect(preview.checks).toEqual([check]);
  preview.contexts![0]!.messages[0]!.text = 'forged';
  const started = runner.start(preview.id, options);
  expect(started.costUsd).toBeGreaterThan(0);
  expect(preview.preparationCostUsd).toBe(started.costUsd);
  expect(() => runner.start(preview.id, options)).toThrow(/used/);
  await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(pin).not.toHaveBeenCalled();
  const test = saved.mock.calls[0]![0];
  expect(test.contextual).toBe(true);
  expect(test.gradingCostUsd).toBeCloseTo(3 * started.costUsd, 10);
  expect(test.costUsd).toBeCloseTo(5 * started.costUsd, 10);
  expect(JSON.stringify(test)).not.toMatch(/Draft|Rewrite|prose|sentences|Private|Fresh/);
  expect(runner.replies(started.id, 0)).toMatchObject({ messages, criteria: options.criteria[0] });
  const candidates = requests.filter(r => !r.system);
  expect(candidates).toHaveLength(2);
  for (const body of candidates) {
    expect(body).not.toHaveProperty('tools');
    expect(body.messages).toEqual([
      { role: 'user', content: messages[0]!.text },
      { role: 'assistant', content: messages[1]!.text },
      { role: 'user', content: prompt },
    ]);
  }
  const grades = requests.filter(r => r.system === GRADE_CONTEXT);
  expect(grades).toHaveLength(2);
  for (const grade of grades) expect(JSON.parse(grade.messages[0]!.content)).toEqual({ messages, prompt, criteria: options.criteria[0], reply: 'Fresh private answer' });
});

it('keeps exclusions out of both answer lanes, including malformed checks', async () => {
  const { runner, saved, requests } = harness(['tools', 'context', 'invalid', 'ready']);
  const plan = await runner.prepareContext(runner.prepare(prepared(4)).id, [0, 1, 2, 3].map(index => ({ index, start: 0 })));
  runner.start(plan.id, { criteria: plan.checks!.map(c => c.criteria), save: false });
  await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
  const test = saved.mock.calls[0]![0];
  expect(Object.values(test.tasks!).map(t => t.status)).toEqual(['tools', 'context', 'error', 'ready']);
  expect(test.done).toBe(test.total);
  expect(requests.filter(r => !r.system)).toHaveLength(2);
});

it('rejects bypass, stale authorization, malformed selections and edits before dispatch', async () => {
  const { runner, requests } = harness();
  expect(() => runner.start(runner.prepare(prepared()).id, options)).toThrow(/Review/);
  for (const rows of [[], [...selections, ...selections], [{ index: -1, start: 0 }], [{ index: 0, start: 1 }], [{ index: 0, start: 3 }]]) {
    await expect(runner.prepareContext(runner.prepare(prepared(2)).id, rows)).rejects.toThrow();
  }
  const stale = prepared();
  stale.plan.expiresAt = new Date(0).toISOString();
  await expect(runner.prepareContext(runner.prepare(stale).id, selections)).rejects.toThrow(/expired/);
  expect(requests).toHaveLength(0);
  for (const criteria of [[], [' '], ['x'.repeat(5000)], ['user@example.org']]) {
    const p = await runner.prepareContext(runner.prepare(prepared()).id, selections);
    expect(() => runner.start(p.id, { criteria, save: false })).toThrow();
  }
  const p = await runner.prepareContext(runner.prepare(prepared()).id, selections);
  const old = target.clientApiKey;
  try {
    target.clientApiKey = 'rotated';
    expect(() => runner.start(p.id, options)).toThrow(/auth changed/);
  } finally { target.clientApiKey = old; }
  expect(requests.every(r => r.system === DERIVE_CONTEXT)).toBe(true);
});

it.each(['cancel', 'clear'])('aborts pending derivation on %s and releases the active lock before resolving', async action => {
  let finishAbort!: () => void;
  const fetcher = vi.fn<typeof fetch>(async (_, init) => {
    if (fetcher.mock.calls.length === 1) {
      return new Promise<Response>((_, reject) => {
        init!.signal!.addEventListener('abort', () => {
          finishAbort = () => reject(new Error('aborted'));
          setTimeout(finishAbort, 10);
        });
      });
    }
    return reply(JSON.stringify(check));
  });
  const runner = new ThinkingTestRunner(() => target, async () => undefined, fetcher);
  const { id } = runner.prepare(prepared(2));
  const pending = runner.prepareContext(id, [{ index: 0, start: 0 }, { index: 1, start: 0 }]);
  if (action === 'cancel') await runner.cancel(id);
  else await runner.clear();
  await expect(pending).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledOnce();
  await expect(runner.prepareContext(id, selections)).rejects.toThrow(/used/);
  const next = await runner.prepareContext(runner.prepare(prepared()).id, omitAll);
  expect(next.contexts).toEqual([{ messages: [], outcome: '' }]);
});

it('pins only approved inputs, retries idempotently, and reruns immutable local revisions after restart', async () => {
  const { runner, pin, saved, requests } = harness();
  const preview = await runner.prepareContext(runner.prepare(prepared()).id, omitAll);
  runner.start(preview.id, { ...options, save: true });
  await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
  const [id, operation, snapshot] = pin.mock.calls[0]!;
  expect(JSON.stringify(snapshot)).not.toMatch(/Omit me|Draft for|Accepted secret|Fresh private|Private judgment/);
  const dir = mkdtempSync(path.join(tmpdir(), 'context-test-'));
  const config = { activityDb: path.join(dir, 'activity.db'), legacyActivityDir: path.join(dir, 'absent'), databaseKey: 'ab'.repeat(32), retentionDays: 30 };
  let log = new ActivityLog(config);
  try {
    log.contextSave(id, operation, snapshot);
    log.contextSave(id, operation, snapshot);
    log.close();
    log = new ActivityLog(config);
    expect(log.contextList()).toEqual([{ id, revision: 1, count: 1, setting, createdAt: expect.any(String) }]);
    const restored = runner.restore(id, log.contextLoad(id, 1));
    expect(restored.checks![0]!.criteria).toBe(options.criteria[0]);
    expect(runner.start(restored.id, { criteria: ['Edited check'], save: true }).costUsd).toBe(0);
    await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(2));
    expect(requests.filter(r => r.system === DERIVE_CONTEXT)).toHaveLength(1);
    log.contextSave(...pin.mock.calls[1]!);
    expect(log.contextLoad(id, 1)).toEqual(snapshot);
    expect(log.contextLoad(id, 2).checks[0]!.criteria).toBe('Edited check');
    const stale = runner.restore(id, snapshot);
    await runner.invalidateCase(id);
    log.contextDelete(id);
    expect(() => runner.start(stale.id, options)).toThrow(/expired/);
    expect(log.contextList()).toEqual([]);
    expect(() => log.contextLoad(id, 1)).toThrow(/unavailable/);
    log.contextSave(id, operation, snapshot);
    log.clear();
    expect(log.contextList()).toEqual([]);
  } finally { log.close(); rmSync(dir, { recursive: true, force: true }); }
});
