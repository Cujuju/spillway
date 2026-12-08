import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONVERSATION_STEPS, STEP_BLOBS, WORKSPACE_URI, writeConversationDb } from './antigravityConversation.fixture';
import {
  CORTEX_STEP_STATUS, CORTEX_STEP_TYPE, conversationOnlySteps, readAntigravityConversation, readStep, stepsSincePreviousResponse, stepTiming, turnStart, verifiedStep,
} from './antigravityConversation';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'spillway-agy-db-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const fixture = async (steps = CONVERSATION_STEPS, options?: Parameters<typeof writeConversationDb>[2]) => {
  const file = path.join(dir, `${Math.random().toString(36).slice(2)}.db`);
  writeConversationDb(file, steps, options);
  return (await readAntigravityConversation(file))!;
};

describe('agy conversation database', () => {
  it('reads usage with thinking, the model code map and the workspace', async () => {
    const c = await fixture();
    expect(c.steps.get(2)!.usage).toEqual({ modelCode: 1532, input: 4697, output: 592, cacheRead: 97932, thinking: 215, responseOutput: 377 });
    expect(c.steps.get(8)!.usage).toMatchObject({ input: 2518, output: 3753, thinking: 42 });
    expect(c.modelNames.get(1532)).toBe('gemini-4-neon-high');
    expect(c.workspace).toBe(WORKSPACE_URI);
  });

  it('times a response from created to first token and stream end', async () => {
    const c = await fixture();
    const timing = stepTiming(c.steps.get(2)!);
    expect(timing.ttftMs).toBeCloseTo(4147.657, 2);
    expect(timing.latencyMs).toBeCloseTo(7093.041, 2);
    // A checkpoint streams nothing visible: no first token, total time runs to completion.
    expect(stepTiming(c.steps.get(8)!)).toEqual({ ttftMs: null, latencyMs: expect.closeTo(29046.727, 2) });
  });

  it('reads tool names and failures, counting failed and unknown tools and parallel-safe wait since the last response', async () => {
    const c = await fixture();
    expect(c.steps.get(4)).toMatchObject({ toolName: 'read_file', status: CORTEX_STEP_STATUS.ERROR, error: 'file does not exist' });
    expect(c.steps.get(5)).toMatchObject({ toolName: 'delegate_task', status: CORTEX_STEP_STATUS.INVALID, error: expect.stringContaining('unknown tool') });
    expect(stepsSincePreviousResponse(c, c.steps.get(2)!)).toEqual({ toolErrors: 0, toolWaitMs: null, interrupted: false });
    const since = stepsSincePreviousResponse(c, c.steps.get(7)!);
    expect(since).toMatchObject({ toolErrors: 2, interrupted: true });
    expect(since.toolWaitMs).toBeCloseTo(16527.526 + 4.622 + 18188.481, 1);
  });

  it('counts overlapping tool runs once', async () => {
    const c = await fixture([{ idx: 1, blob: 'planner' }, { idx: 2, blob: 'toolDone' }, { idx: 3, blob: 'toolDone' }, { idx: 4, blob: 'planner2' }]);
    expect(stepsSincePreviousResponse(c, c.steps.get(4)!).toolWaitMs).toBeCloseTo(16527.526, 2);
  });

  it('lists canceled steps the transcript lacks, with their turn', async () => {
    const c = await fixture();
    expect(conversationOnlySteps(c).map((s) => s.index)).toEqual([6]);
    expect(c.steps.get(6)!.usage).toEqual({ modelCode: 1532, input: 3010, output: 667, cacheRead: 471425, thinking: 667, responseOutput: null });
    expect(turnStart(c, c.steps.get(6)!)).toBe(1);
  });

  it('accepts usage only when it repeats the transcript counts and adds up', async () => {
    const c = await fixture();
    const counts = { input: 4697, output: 592, cacheRead: 97932 };
    expect(verifiedStep(c, 2, CORTEX_STEP_TYPE.PLANNER_RESPONSE, counts)?.index).toBe(2);
    expect(verifiedStep(c, 2, CORTEX_STEP_TYPE.PLANNER_RESPONSE, { ...counts, output: 593 })).toBeNull();
    expect(verifiedStep(c, 2, CORTEX_STEP_TYPE.PLANNER_RESPONSE, { ...counts, cacheRead: 0 })).toBeNull();
    expect(verifiedStep(c, 2, CORTEX_STEP_TYPE.CHECKPOINT, counts)).toBeNull();
    expect(verifiedStep(c, 99, CORTEX_STEP_TYPE.PLANNER_RESPONSE, counts)).toBeNull();
  });

  it('reads a malformed blob as unknown fields instead of failing the conversation', async () => {
    const c = await fixture([{ idx: 1, blob: 'planner', metadata: Buffer.from('4a05ffffffffff', 'hex') }, { idx: 2, blob: 'planner2' }], { trajectory: null });
    expect(c.steps.get(1)).toMatchObject({ usage: null, createdMs: null, type: CORTEX_STEP_TYPE.PLANNER_RESPONSE });
    expect(c.steps.get(2)!.usage?.thinking).toBe(323);
    expect(c.workspace).toBeNull();
    expect(readStep({ idx: 1, type: 15, status: 3, metadata: Buffer.from(STEP_BLOBS.planner.metadata.slice(0, 20), 'hex'), error: null }).usage).toBeNull();
  });

  it('returns null for a missing database', async () => {
    expect(await readAntigravityConversation(path.join(dir, 'missing.db'))).toBeNull();
  });

  it('keeps every field of a step whose metadata holds a negative int64', async () => {
    // Field 99 = -1 as int64 (10-byte varint), appended to a real planner blob.
    const metadata = Buffer.concat([Buffer.from(STEP_BLOBS.planner.metadata, 'hex'), Buffer.from('9806ffffffffffffffffff01', 'hex')]);
    const c = await fixture([{ idx: 1, blob: 'planner', metadata }]);
    expect(c.steps.get(1)!.usage).toEqual({ modelCode: 1532, input: 4697, output: 592, cacheRead: 97932, thinking: 215, responseOutput: 377 });
    expect(stepTiming(c.steps.get(1)!).latencyMs).toBeCloseTo(7093.041, 2);
  });
});
