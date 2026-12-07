import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ActivityEvent } from '@shared/types';
import { CONVERSATION_STEPS, TRANSCRIPT_LINES, WORKSPACE_URI, writeConversationDb, type FixtureStep } from './antigravityConversation.fixture';
import { CORTEX_STEP_STATUS } from './antigravityConversation';
import { clientFileWork, importClientFile, type ImportSink } from './clientLogImport';

const CONVERSATION = 'conv-1';
let root: string, transcript: string, database: string;
let states: Map<string, string>, records: Map<string, ActivityEvent>, batches: ActivityEvent[][];
const sink: ImportSink = {
  checkpoint: (f) => states.get(f),
  importBatch: (f, s, events) => { states.set(f, s); batches.push(events); for (const e of events) records.set(e.requestId, e); },
};

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'spillway-agy-import-'));
  const logs = path.join(root, 'antigravity-acp', 'brain', CONVERSATION, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  await mkdir(path.join(root, 'antigravity-acp', 'conversations'));
  transcript = path.join(logs, 'transcript.jsonl');
  database = path.join(root, 'antigravity-acp', 'conversations', `${CONVERSATION}.db`);
  states = new Map(); records = new Map(); batches = [];
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const write = async (lines: object[] = TRANSCRIPT_LINES, steps: FixtureStep[] | null = CONVERSATION_STEPS) => {
  await writeFile(transcript, lines.map((l) => JSON.stringify(l) + '\n').join(''));
  if (steps) writeConversationDb(database, steps);
};
const byStep = (step: number) => [...records.values()].find((e) => e.requestId === requestFor(step));
let ids = new Map<number, string>();
const requestFor = (step: number) => ids.get(step);
const run = async () => {
  await importClientFile(transcript, 'antigravity', sink);
  // Request IDs hash `<session>:<step>:<created_at>`; map them back by created_at for assertions.
  ids = new Map([...records.values()].map((e) => [Number(TRANSCRIPT_LINES.find((l) => l.created_at === e.at)?.step_index ?? 6), e.requestId]));
};

it('adds thinking, timing, tool outcome and workspace to verified transcript steps', async () => {
  await write();
  await run();
  expect(byStep(2)).toMatchObject({
    model: 'gemini-4-neon', reasoningEffort: 'high', thinkingTokens: 215, hasThinking: true, inputTokens: 4697 + 97932, cachedTokens: 97932, outputTokens: 592,
    ttftMs: expect.closeTo(4147.657, 2), latencyMs: expect.closeTo(7093.041, 2), workspace: WORKSPACE_URI, failed: false, turnKey: 'agy:1',
    outcome: { source: 'client-log', stopReason: null, toolErrors: 0, interrupted: false, toolWaitMs: null },
  });
  expect(byStep(7)!.outcome).toMatchObject({ toolErrors: 2, interrupted: true, toolWaitMs: expect.closeTo(34720.629, 1) });
});

it('resolves a placeholder model from the step model code', async () => {
  await write();
  await run();
  expect(byStep(7)).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high', thinkingTokens: 323 });
});

it('imports compaction checkpoints as their own session under the conversation', async () => {
  await write();
  await run();
  expect(byStep(8)).toMatchObject({
    sessionId: `agy:${CONVERSATION}:checkpoint`, parentSessionId: `agy:${CONVERSATION}`, sessionKind: 'compaction',
    model: 'gemini-4-neon', reasoningEffort: 'high', thinkingTokens: 42, inputTokens: 2518 + 440290, outputTokens: 3753, ttftMs: null, turnKey: 'agy:1',
  });
});

it('imports a canceled step only the database holds, once, under the transcript identity rule', async () => {
  await write();
  await run();
  const canceled = [...records.values()].filter((e) => e.outcome?.stopReason === 'CORTEX_STEP_STATUS_CANCELED');
  expect(canceled).toEqual([expect.objectContaining({
    at: '2026-11-24T21:17:27Z', model: 'gemini-4-neon', thinkingTokens: 667, outputTokens: 667, inputTokens: 3010 + 471425, failed: false, turnKey: 'agy:1',
    sessionId: `agy:${CONVERSATION}`,
  })]);
  expect(records.size).toBe(4);
  // A cleared step was DONE in the transcript first: the database copy takes the same request ID, so it adds nothing.
  await rm(database);
  writeConversationDb(database, CONVERSATION_STEPS.map((s) => (s.idx === 2 ? { ...s, status: CORTEX_STEP_STATUS.CLEARED } : s)));
  await importClientFile(transcript, 'antigravity', sink);
  expect(records.size).toBe(4);
  expect(batches.at(-1)!.map((e) => e.requestId).sort()).toEqual([requestFor(2), requestFor(6)].sort());
});

it('leaves database fields null when the step does not match the transcript', async () => {
  await write(TRANSCRIPT_LINES.map((l) => (l.step_index === 2 ? { ...l, output_tokens: 593 } : l)));
  await run();
  const e = [...records.values()].find((r) => r.outputTokens === 593)!;
  expect(e).toMatchObject({ thinkingTokens: null, ttftMs: null, latencyMs: null, model: 'gemini-4-neon' });
  expect(e.outcome).toBeUndefined();
});

it('imports transcripts without a database as before', async () => {
  await write(TRANSCRIPT_LINES, null);
  await run();
  const e = [...records.values()].find((r) => r.outputTokens === 592)!;
  expect(e).toMatchObject({ thinkingTokens: null, ttftMs: null });
  expect(e.workspace).toBeUndefined();
  // A placeholder model stays when nothing names it; the checkpoint after it takes the conversation's latest model.
  expect([...records.values()].map((r) => r.model)).toEqual(['gemini-4-neon', 'MODEL_PLACEHOLDER_M532', 'MODEL_PLACEHOLDER_M532']);
});

it('re-imports a finished transcript when only its database changed', async () => {
  await write(TRANSCRIPT_LINES, CONVERSATION_STEPS.filter((s) => s.idx !== 6));
  await run();
  expect(records.size).toBe(3);
  expect(await clientFileWork(transcript, sink)).toBe('skip');
  await rm(database);
  writeConversationDb(database, CONVERSATION_STEPS);
  expect(await clientFileWork(transcript, sink)).toBe('import');
  await importClientFile(transcript, 'antigravity', sink);
  expect(records.size).toBe(4);
  expect(await clientFileWork(transcript, sink)).toBe('skip');
});
