import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { EVERY_REQUEST } from '@shared/activityScope';
import { DEFAULT_ARCHIVE_POLICY } from '@shared/archive';
import type { ActivityEvent } from '@shared/types';
import type { Db } from './activityDb';
import { group } from './retainedTurns';
import { prepareTest } from './thinkingTestPlan';
import { ThinkingTestRunner } from './thinkingTestRunner';

const setting = { provider: 'claude', model: 'claude-sonnet-4-6', effort: 'high' };
const alternative = { ...setting, effort: 'low' };
const at = new Date().toISOString();
const query = { from: Date.parse(at), to: Date.parse(at), scope: EVERY_REQUEST };
const req = { source: 'claude-code' as const, setting, alternatives: [alternative], turns: 40, query };
const archive = { captureWindow: () => ({ policy: DEFAULT_ARCHIVE_POLICY, trimmedThrough: null }), captureMetadata: vi.fn(() => null), detail: vi.fn(() => null) };
const prepared = (events: ActivityEvent[]) => prepareTest({} as Db, archive, req, { snapshot: (_, run) => run(() => group(events)) });
const session = 'sample';
const event = (id: string) => ({ at, sessionId: 'claude:' + session, sessionKind: 'root', turnKey: 'claude:' + id,
  provider: setting.provider, model: setting.model, reasoningEffort: setting.effort, upstreamId: id, outputTokens: 100 } as ActivityEvent);
function pair(id: string, content: unknown) {
  return [{ type: 'user', sessionId: session, promptId: id, message: { role: 'user', content } },
    { type: 'assistant', sessionId: session, message: { id, model: setting.model } }];
}
const dirs: string[] = [];
function transcript(rows: unknown[], compressed = false) {
  const dir = mkdtempSync(path.join(tmpdir(), 'thinking-local-'));
  dirs.push(dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
  const project = path.join(dir, 'projects', 'example');
  mkdirSync(project, { recursive: true });
  const lines = rows.map(row => JSON.stringify(row)).join('\n');
  writeFileSync(path.join(project, session + '.jsonl' + (compressed ? '.zst' : '')), compressed ? zstdCompressSync(lines) : lines);
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.each([false, true])('draws 40 unique retained prompts without captures and previews only that sample (compressed %s)', async compressed => {
  const events = Array.from({ length: req.turns + 5 }, (_, i) => event(String(i)));
  transcript(events.flatMap(e => pair(e.upstreamId!, 'Question ' + e.upstreamId)), compressed);
  const p = await prepared(events);
  expect(p.plan).toMatchObject({ source: req.source, eligibleTurns: events.length, replayableTurns: events.length, clickhouseTurns: 0 });
  const completion = await prepareTest({} as Db, archive, { ...req, assessment: 'completion' }, { snapshot: (_, run) => run(() => group(events)) });
  expect(completion.plan.assessment).toBe('completion');
  expect(completion.plan.estimatedCostUsd).toBeGreaterThan(p.plan.estimatedCostUsd);
  expect(new Set(p.samples.map(s => s.prompt)).size).toBe(req.turns);
  expect(archive.detail).not.toHaveBeenCalled();
  const fetcher = vi.fn(), save = vi.fn();
  const runner = new ThinkingTestRunner(() => ({ endpoint: 'http://localhost:1234', clientApiKey: 'synthetic' }), save, fetcher);
  expect(runner.prepare(p).prompts).toEqual(p.samples.map(s => s.prompt));
  expect(fetcher).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it('matches scope and message identity, skipping notices, tool results, duplicate text and missing files', async () => {
  const rows = [
    ...pair('old', 'Expired turn'), ...pair('one', 'Question'), ...pair('two', 'Question'),
    ...pair('slash', ' <command-message>review</command-message>\n<command-name>/review</command-name>'),
    ...pair('tool', [{ type: 'tool_result', content: 'output' }]),
    ...pair('job', 'Delegated task "Build" [completed]'), ...pair('pr', 'Update on pull request #10 (link)'),
    ...pair('sensitive', 'password: ' + crypto.randomUUID()), ...pair('outside', 'Outside the query'),
    ...pair('mismatch', 'Wrong upstream'), ...pair('fallback', [{ type: 'text', text: 'Second question' }]),
    ...pair('meta', 'Client data').map(r => ({ ...r, isMeta: true })),
  ];
  transcript(rows);
  const p = await prepared([
    ...['one', 'two', 'slash', 'tool', 'job', 'pr', 'sensitive', 'meta'].map(event),
    { ...event('outside'), at: new Date(query.from - 1).toISOString() },
    { ...event('mismatch'), upstreamId: 'different' }, { ...event('fallback'), upstreamId: null },
    { ...event('one'), sessionId: 'claude:unrelated' },
  ]);
  expect(p.samples.map(s => s.prompt).sort()).toEqual(['Question', 'Second question']);
  expect(p.plan.skipped).toEqual(expect.arrayContaining([
    { reason: 'duplicate prompt', turns: 1 }, { reason: 'possible credential in prompt', turns: 1 },
    { reason: 'automated client message', turns: 3 },
  ]));
});

const contextual = (events: ActivityEvent[]) => prepareTest({} as Db, archive, { ...req, assessment: 'contextual' }, { snapshot: (_, run) => run(() => group(events)) });
function exchange(id: string, prompt: string, answer: string) {
  return [pair(id, prompt)[0]!, { type: 'assistant', sessionId: session, message: { id, role: 'assistant', model: setting.model,
    content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: answer }], stop_reason: 'end_turn' } }];
}

it.each([false, true])('matches Claude context before the retained task and only its complete answer (compressed %s)', async compressed => {
  transcript([...exchange('a', 'Earlier', 'Earlier answer'), ...exchange('b', 'Prior', 'Last answer'),
    ...exchange('c', 'Explain', 'Because'), ...exchange('d', 'Later', 'Later answer')], compressed);
  const { samples } = await contextual([event('c')]);
  expect(samples[0]?.context).toEqual({ messages: [{ role: 'user', text: 'Prior' }, { role: 'assistant', text: 'Last answer' }], outcome: 'Because' });
  expect((await contextual([{ ...event('c'), upstreamId: 'd' }])).samples).toEqual([]);
  expect((await contextual([event('a')])).samples).toEqual([]);
});

it('rejects ambiguous, interrupted and branched Claude turns', async () => {
  const [task, answer] = exchange('c', 'Question', 'Complete');
  for (const rows of [[task], [task, answer, task, answer], [task, { ...answer, parentUuid: 'different' }],
    [task, { ...answer, isApiErrorMessage: true }], [task, { ...answer, isSidechain: true }], [task, ...exchange('next', 'Other', 'Wrong')]]) {
    transcript([...exchange('prior', 'Prior', 'Answer'), ...rows]);
    expect((await contextual([event('c')])).samples).toEqual([]);
  }
});

it('requires matching Claude tool continuations and the retained terminal response', async () => {
  const task = exchange('c', 'Task', 'unused')[0];
  const step = { type: 'assistant', sessionId: session, message: { role: 'assistant', id: 'c', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'tool', input: 'private' }] } };
  const result = pair('unused', [{ type: 'tool_result', tool_use_id: 'tool', content: 'private' }])[0];
  const final = exchange('final', 'unused', 'Complete')[1];
  const events = [event('c'), { ...event('final'), turnKey: 'claude:c' }];
  transcript([...exchange('b', 'Prior', 'Answer'), task, step, result, final]);
  const { samples } = await contextual(events);
  expect(samples[0]?.context?.outcome).toBe('Complete');
  expect(JSON.stringify(samples)).not.toContain('private');
  expect((await contextual([event('c')])).samples).toEqual([]);
  transcript([...exchange('b', 'Prior', 'Answer'), task, step, final]);
  expect((await contextual(events)).samples).toEqual([]);
});

it('bridges benign turn metadata and progress records in parentUuid chains while breaking on compaction', async () => {
  const [priorU, priorA] = exchange('b', 'Prior', 'Answer');
  const [taskU, taskA] = exchange('c', 'Follow up', 'Done');
  transcript([
    { ...priorU, uuid: 'u1', parentUuid: null },
    { ...priorA, uuid: 'a1', parentUuid: 'u1' },
    { type: 'system', subtype: 'turn_duration', sessionId: session, uuid: 's1', parentUuid: 'a1' },
    { type: 'system', subtype: 'stop_hook_summary', sessionId: session, uuid: 's2', parentUuid: 's1' },
    { ...taskU, uuid: 'u2', parentUuid: 's2' },
    { type: 'assistant', sessionId: session, uuid: 'a2', parentUuid: 'u2', message: { role: 'assistant', id: 'c', stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'tool', input: 'private' }] } },
    { type: 'progress', sessionId: session, uuid: 'p1', parentUuid: 'a2' },
    { ...pair('unused', [{ type: 'tool_result', tool_use_id: 'tool', content: 'ok' }])[0], uuid: 'u3', parentUuid: 'p1' },
    { ...taskA, uuid: 'a3', parentUuid: 'u3', message: { ...taskA!.message, id: 'final' } },
  ]);
  const events = [event('c'), { ...event('final'), turnKey: 'claude:c' }];
  expect((await contextual(events)).samples[0]?.context).toEqual({
    messages: [{ role: 'user', text: 'Prior' }, { role: 'assistant', text: 'Answer' }],
    outcome: 'Done',
  });
  transcript([
    { ...priorU, uuid: 'u1', parentUuid: null },
    { ...priorA, uuid: 'a1', parentUuid: 'u1' },
    { type: 'system', subtype: 'compact_boundary', sessionId: session, uuid: 'cb1', parentUuid: 'a1' },
    { ...taskU, uuid: 'u2', parentUuid: 'cb1' },
    { ...taskA, uuid: 'a2', parentUuid: 'u2' },
  ]);
  expect((await contextual([event('c')])).samples).toEqual([]);
});
