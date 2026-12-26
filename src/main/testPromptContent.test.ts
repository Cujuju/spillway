import { expect, it } from 'vitest';
import { EVERY_REQUEST } from '@shared/activityScope';
import { DEFAULT_ARCHIVE_POLICY, type ArchiveDetail } from '@shared/archive';
import type { ActivityEvent } from '@shared/types';
import type { Db } from './activityDb';
import { group } from './retainedTurns';
import { capturedContext } from './testPromptContent';
import { prepareTest } from './thinkingTestPlan';

const user = (content: unknown) => ({ role: 'user', content });
const assistant = (content: unknown) => ({ role: 'assistant', content });
const text = (text: string) => ({ type: 'text', text });
const hidden = { type: 'thinking', thinking: 'private' };
const messages = [user('Earlier'), assistant('Earlier answer'), user('Previous'), assistant([hidden, text('Answer')]), user('Task')];
const reply = { stop_reason: 'end_turn', content: [hidden, text('Final')] };
const exchange = (items: unknown[] = messages, response: unknown = reply) => ({
  state: 'complete', method: 'POST', format: 'http', path: '/v1/messages', requestEncoding: '', responseEncoding: '',
  request: JSON.stringify({ messages: items }), response: JSON.stringify(response),
} as ArchiveDetail);
const expected = { prompt: 'Task', context: { messages: [{ role: 'user', text: 'Previous' }, { role: 'assistant', text: 'Answer' }], outcome: 'Final' } };

it('keeps only the preceding exchange, across Messages, chat and Responses', () => {
  expect(capturedContext(exchange())).toEqual(expected);
  const chat = exchange(messages, { choices: [{ finish_reason: 'stop', message: assistant('Final') }] });
  expect(capturedContext({ ...chat, path: '/v1/chat/completions' })).toEqual(expected);
  const output = [{ type: 'reasoning', summary: 'secret' }, { type: 'message', ...assistant([{ type: 'output_text', text: 'Final' }]) }];
  const input = [...messages.slice(0, -1), { role: 'developer', content: 'secret' }, user('Task')];
  const response = 'data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', output } }) + '\n\n';
  expect(capturedContext({ ...exchange(), path: '/v1/responses', request: JSON.stringify({ input }), response })).toEqual(expected);
});

it('rejects missing, ambiguous, incomplete and unsafe context or outcomes without exposing the source text', () => {
  for (const bad of [exchange([user('Task')]), exchange([...messages, user('Next')]), exchange(messages, { ...reply, stop_reason: 'max_tokens' }),
    exchange(messages, { ...reply, content: [{ type: 'tool_use' }] }), { ...exchange(), response: 'private' },
    { ...exchange(), responseCut: { offset: 1, omitted: 5 } }, { ...exchange(), previewOnly: true },
    { ...exchange(), response: 'data: {"type":"message_start"}\n\n' }, { ...exchange(), response: '' },
    exchange(messages, { ...reply, content: [text('password: ' + crypto.randomUUID())] }),
    exchange([user('Question'), assistant('a'.repeat(65_000)), user('Task')]),
    exchange([user('Question'), assistant('Text <command-name>/help</command-name>'), user('Task')]),
    exchange([user([text('Question'), { type: 'image' }]), assistant('Answer'), user('Task')])]) {
    expect(() => capturedContext(bad)).toThrow(/^(?!.*private).+/);
  }
});

const setting = { provider: 'claude', model: 'claude-sonnet-4-6', effort: 'high' };
const req = { setting, alternatives: [{ ...setting, effort: 'low' }], query: { from: 0, to: Date.now(), scope: EVERY_REQUEST }, turns: 10, assessment: 'contextual' as const };
const event = (traceId: string) => ({ traceId, sessionId: 'session', sessionKind: 'root', turnKey: 'one', at: new Date(req.query.to).toISOString(),
  provider: setting.provider, model: setting.model, reasoningEffort: setting.effort, outputTokens: 10 } as ActivityEvent);

it('uses only the matching terminal step, with identical prefix and no new user task', async () => {
  const first = exchange(messages, { stop_reason: 'tool_use' });
  const tools = [assistant([{ type: 'tool_use', id: 'a' }]), user([{ type: 'tool_result', tool_use_id: 'a', content: 'private' }])];
  const last = exchange([...messages, ...tools]);
  const run = (end: ArchiveDetail) => prepareTest({} as Db, {
    captureWindow: () => ({ policy: DEFAULT_ARCHIVE_POLICY, trimmedThrough: null }),
    captureMetadata: () => ({ ...first, bytes: 1 }), detail: trace => trace === 'first' ? first : end,
  }, req, { snapshot: (_, read) => read(() => group([event('first'), event('last')])) });
  const result = await run(last);
  expect(result.samples).toMatchObject([expected]);
  expect(result.plan.estimatedCostUsd).toBeGreaterThan(0);
  expect((await run({ ...last, sessionId: 'wrong' })).samples).toEqual([]);
  expect((await run(exchange([...messages, ...tools, user('New task')]))).samples).toEqual([]);
  expect((await run(exchange([...messages.slice(1), ...tools]))).samples).toEqual([]);
  expect((await run(exchange([...messages, ...tools], { ...reply, content: [text('Long'.repeat(1000))] }))).plan.estimatedCostUsd).toBeGreaterThan(result.plan.estimatedCostUsd);
});
