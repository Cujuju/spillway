import { expect, it, vi } from 'vitest';
import { baselineComparison, costPerPass, savingPerPass, type ThinkingTest } from '@shared/thinkingTest';
import { GRADE_TASK, parseJudge, parseTask, SCREEN_TASK } from './thinkingTestCodec';
import { TEST_PLAN_TTL_MS, type PreparedTest } from './thinkingTestPlan';
import { ThinkingTestRunner } from './thinkingTestRunner';

const setting = { provider: 'claude', model: 'claude-sonnet-4-6', effort: 'high' };
const alternative = { ...setting, effort: 'medium' };
const target = () => ({ endpoint: 'http://localhost:1234', clientApiKey: 'synthetic' });
const assessment = { category: 'Writing', status: 'ready', criteria: 'Deliver the private text.' };
const prepared = (prompts: string[]): PreparedTest => ({
  plan: { mode: 'prompt', assessment: 'completion', id: crypto.randomUUID(), setting, alternatives: [alternative],
    sampled: [{ kind: 'question', turns: prompts.length }], eligibleTurns: prompts.length, replayableTurns: prompts.length,
    clickhouseTurns: 0, skipped: [], estimatedCostUsd: 0, expiresAt: new Date(Date.now() + TEST_PLAN_TTL_MS).toISOString() },
  shares: { question: 1, change: 0, long: 0 },
  samples: prompts.map(prompt => ({ turnAt: new Date().toISOString(), traceId: 'same', kind: 'question', prompt, outputTokens: 20 })),
});
function reply(text: string) {
  return Response.json({ content: [{ type: 'text', text }], usage: { input_tokens: 5, output_tokens: 10 } });
}

it('screens once, hides criteria from contestants, and measures the same baseline successes per category', async () => {
  const prompts = ['Write a private note', 'Explain this private snippet'];
  const save = vi.fn(async (_test: ThinkingTest) => undefined);
  const screen: string[] = [], grades: unknown[] = [], answers: unknown[] = [];
  const runner = new ThinkingTestRunner(target, save, async (_url, init) => {
    const { system, messages, output_config: config } = JSON.parse(String(init?.body));
    const content = messages[0].content;
    if (system === SCREEN_TASK) {
      const { prompt } = JSON.parse(content);
      screen.push(prompt);
      return reply(JSON.stringify({ ...assessment, category: prompt === prompts[0] ? 'Writing' : 'Coding' }));
    }
    if (system === GRADE_TASK) {
      const data = JSON.parse(content);
      grades.push(data);
      return reply(JSON.stringify({ verdict: data.reply === 'Clarify?' ? 'fail' : 'pass', reason: 'Private explanation' }));
    }
    answers.push(messages);
    return reply(config.effort === alternative.effort && content === prompts[0] ? 'Clarify?' : 'Delivered');
  });
  const plan = runner.prepare(prepared(prompts));
  expect(screen).toHaveLength(0);
  runner.start(plan.id);
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
  const test = save.mock.calls[0]![0];
  expect(screen).toEqual(prompts);
  expect(answers).toEqual(prompts.flatMap(content => Array(2).fill([{ role: 'user', content }])));
  expect(grades).toHaveLength(4);
  expect(grades.every(g => Object.keys(g as object).sort().join() === 'criteria,prompt,reply')).toBe(true);
  expect(grades).toContainEqual({ prompt: prompts[0], criteria: assessment.criteria, reply: 'Clarify?' });
  expect(test.tasks).toEqual({ 0: { category: 'Writing', status: 'ready' }, 1: { category: 'Coding', status: 'ready' } });
  expect(baselineComparison(test, alternative)).toEqual({ passed: 1, graded: 2, ungraded: 0, misses: [0] });
  expect(baselineComparison(test, alternative, 'Writing')).toEqual({ passed: 0, graded: 1, ungraded: 0, misses: [0] });
  expect(baselineComparison(test, alternative, 'Coding')).toEqual({ passed: 1, graded: 1, ungraded: 0, misses: [] });
  const [high, medium] = test.results;
  expect(test.gradingCostUsd).toBeCloseTo(3 * high!.costUsd!, 10);
  expect(test.costUsd).toBeCloseTo(test.gradingCostUsd! + high!.costUsd! + medium!.costUsd!, 10);
  expect(high!.weightedMatchShare).toBeNull();
  expect(costPerPass(test, high!)).toEqual(high!.costUsd! / 2);
  expect(costPerPass(test, medium!)).toEqual(medium!.costUsd);
  expect(savingPerPass(test, medium!)).toBeCloseTo(-1);
  expect(savingPerPass(test, { ...medium!, costUsd: high!.costUsd! / 4 })).toBeCloseTo(0.5);
  expect(savingPerPass(test, { ...medium!, graded: 1 })).toBeNull();
  expect(costPerPass({ ...test, state: 'canceled' }, high!)).toBeNull();
  for (const change of [{ errors: 1 }, { matched: 0 }, { costUsd: null }]) expect(costPerPass(test, { ...high!, ...change })).toBeNull();
  expect(runner.replies(plan.id, 0)?.criteria).toBe(assessment.criteria);
  expect(JSON.stringify(test)).not.toMatch(/private|Clarify|Delivered/i);
});

it('never generates answers or scores when context, tools or a valid assessment are missing', async () => {
  const save = vi.fn(async (_test: ThinkingTest) => undefined);
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body));
    const status = JSON.parse(messages[0].content).prompt;
    return reply(JSON.stringify({ ...assessment, status }));
  });
  const runner = new ThinkingTestRunner(target, save, fetcher);
  const plan = runner.prepare(prepared(['context', 'tools', 'invalid']));
  runner.start(plan.id);
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
  const test = runner.status(plan.id);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(test).toMatchObject({ state: 'complete', done: 6, total: 6, grades: [],
    tasks: { 0: { status: 'context' }, 1: { status: 'tools' }, 2: { status: 'error' } } });
  expect(test.results.every(r => !r.errors && !r.graded && r.costUsd === 0)).toBe(true);
  expect(test.costUsd).toBeGreaterThan(0);
  expect(test.costUsd).toEqual(test.gradingCostUsd);
  expect(baselineComparison(test, alternative).graded).toBe(0);
});

it('rejects unknown categories, extra fields and missing criteria', () => {
  for (const change of [{ category: 'private' }, { extra: 1 }, { criteria: ' ' }, { criteria: null }]) {
    expect(() => parseTask(JSON.stringify({ ...assessment, ...change }))).toThrow();
  }
});

it('aborts shared screening without sending model attempts', async () => {
  const fetcher = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('Canceled')));
  }));
  const runner = new ThinkingTestRunner(target, async () => undefined, fetcher);
  const plan = runner.prepare(prepared(['one', 'two']));
  runner.start(plan.id);
  await runner.cancel(plan.id);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(runner.status(plan.id)).toMatchObject({ state: 'canceled', grades: [], tasks: {} });
});

const verdict = { verdict: 'pass', reason: 'Complete.' };
const usage = { input_tokens: 5, output_tokens: 10 };
const stream = (...events: unknown[]) => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));

async function runTasks(prompts: string[], respond: (system: string | undefined, prompt: string, effort?: string) => Response) {
  const save = vi.fn(async (_test: ThinkingTest) => undefined);
  const runner = new ThinkingTestRunner(target, save, async (_url, init) => {
    const { system, messages, output_config: config } = JSON.parse(String(init?.body));
    const content = messages[0].content;
    return respond(system, system ? JSON.parse(content).prompt : content, config?.effort);
  });
  runner.start(runner.prepare(prepared(prompts)).id);
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
  return save.mock.calls[0]![0];
}

it('counts five terminal truncations against ten baseline passes, including stream usage', async () => {
  const truncated = [
    () => Response.json({ stop_reason: 'max_tokens', content: [], usage }),
    () => Response.json({ choices: [{ finish_reason: 'length', message: { content: 'Partial' } }], usage }),
    () => stream({ type: 'message_start', message: { usage: { input_tokens: 5 } } },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 10 } }, { type: 'message_stop' }),
    () => stream({ choices: [{ delta: {}, finish_reason: 'length' }] }, { choices: [], usage }),
    () => stream({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage } }),
  ];
  let judgments = 0;
  const test = await runTasks(Array.from({ length: 10 }, (_, i) => String(i)), (system, prompt, effort) => {
    if (system === SCREEN_TASK) return reply(JSON.stringify(assessment));
    if (system === GRADE_TASK) { judgments++; return reply(JSON.stringify(verdict)); }
    return (effort === alternative.effort && truncated[Number(prompt)]?.()) || reply('Complete');
  });
  expect(judgments).toBe(15);
  expect(test.results[0]!.costUsd).toBeGreaterThan(0);
  expect(test.results[1]).toMatchObject({ graded: 10, matched: 5, errors: 0, costUsd: test.results[0]!.costUsd });
  expect(baselineComparison(test, alternative, 'Writing')).toEqual({ passed: 5, graded: 10, ungraded: 0, misses: [0, 1, 2, 3, 4] });
  expect(test.grades.filter(g => g.outcome === 'fail').every(g => g.reason.includes('truncated'))).toBe(true);
});

it('counts explicit refusals but leaves interrupted streams and malformed responses ungraded', async () => {
  const test = await runTasks(['claude', 'chat', 'stream', 'broken', 'invalid'], (system, prompt) => {
    if (system === SCREEN_TASK) return reply(JSON.stringify(assessment));
    if (system === GRADE_TASK) return reply(JSON.stringify(verdict));
    if (prompt === 'claude') return Response.json({ stop_reason: 'refusal', content: [], usage });
    if (prompt === 'chat') return Response.json({ choices: [{ finish_reason: 'stop', message: { refusal: 'Private refusal' } }], usage });
    if (prompt === 'stream') return stream({ choices: [{ delta: { refusal: 'Private refusal' } }] }, { choices: [{ finish_reason: 'stop' }], usage });
    if (prompt === 'broken') return stream({ choices: [{ delta: { refusal: 'Partial' } }] });
    return Response.json({ content: [{ type: 'text', text: {} }] });
  });
  expect(test.results[1]).toMatchObject({ graded: 3, matched: 0, errors: 2 });
  for (const g of test.grades.filter(g => g.outcome === 'fail')) {
    expect(g.reason).toContain('refused');
    expect(g.costUsd).toBeGreaterThan(0);
  }
  expect(JSON.stringify(test)).not.toContain('Private refusal');
});

it.each([SCREEN_TASK, GRADE_TASK])('distinguishes unknown check cost from an invalid billed verdict (%#)', async purpose => {
  const run = (failure: () => Response) => runTasks(['one'], system => {
    if (system === purpose) return failure();
    return system ? reply(JSON.stringify(assessment)) : reply('Answer');
  });
  const missing = await run(() => new Response(null, { status: 503 }));
  expect(missing.gradingCostUsd).toBeNull();
  const invalid = await run(() => reply('{}'));
  expect(invalid.gradingCostUsd).toBeGreaterThan(0);
  const truncated = await run(() => Response.json({ stop_reason: 'max_tokens', usage,
    content: [{ type: 'text', text: JSON.stringify(purpose === SCREEN_TASK ? assessment : verdict) }] }));
  expect(truncated.gradingCostUsd).toEqual(invalid.gradingCostUsd);
  for (const test of [missing, invalid, truncated]) {
    expect(test.tasks?.[0]?.status).toBe(purpose === SCREEN_TASK ? 'error' : 'ready');
    expect(test.results[1]).toMatchObject({ graded: 0, errors: purpose === SCREEN_TASK ? 0 : 1 });
  }
});

it('accepts one surrounding JSON fence without relaxing the schema or accepting prose', () => {
  const fence = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```';
  expect(parseTask(fence(assessment)).criteria).toBe(assessment.criteria);
  expect(parseJudge(fence(verdict)).outcome).toBe('pass');
  for (const [parse, value] of [[parseTask, assessment], [parseJudge, verdict]] as const) {
    const body = fence(value);
    for (const bad of ['Intro\n' + body, body + '\nNote', body + '\n' + body, fence({ ...value, extra: true })]) {
      expect(() => parse(bad)).toThrow();
    }
  }
});
