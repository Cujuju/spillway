import { expect, it } from 'vitest';
import { readOutcome, readWebSocketOutcome } from './requestOutcome';

const messages = JSON.stringify({ messages: [
  { role: 'user', content: [{ type: 'tool_result', is_error: true }] },
  { role: 'assistant', content: [{ type: 'tool_use' }] },
  { role: 'user', content: [
    { type: 'tool_result', is_error: true },
    { type: 'tool_result', is_error: false },
    { type: 'text', text: '[Request interrupted by user for tool use]' },
  ] },
] });
const sse = (events: object[]) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');

it('reads the Anthropic stream stop reason and signals from user input after the last assistant message', () => {
  const response = sse([
    { type: 'message_start', message: { stop_reason: null } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    { type: 'message_stop' },
  ]);
  expect(readOutcome('/v1/messages', messages, response)).toEqual({ stopReason: 'tool_use', toolErrors: 1, interrupted: true });
});

it('reads the Anthropic stop reason when tool input JSON is truncated', () => {
  const response = sse([
    { type: 'message_start', message: { stop_reason: null, content: [] } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
    { type: 'message_stop' },
  ]);
  expect(readOutcome('/v1/messages', messages, response)?.stopReason).toBe('max_tokens');
});

it('reads a chat completion finish reason', () => {
  const response = JSON.stringify({ choices: [{ finish_reason: 'stop' }] });
  expect(readOutcome('/v1/chat/completions', '{}', response)).toEqual({ stopReason: 'stop', toolErrors: null, interrupted: null });
});

it('reads the status from a Responses completion event', () => {
  const response = sse([{ type: 'response.completed', response: { status: 'completed' } }]);
  expect(readOutcome('/v1/responses', '{}', response)).toEqual({ stopReason: 'completed', toolErrors: null, interrupted: null });
});

it('reads the response status when a WebSocket turn ends with response.done', () => {
  const message = JSON.stringify({ type: 'response.done', response: { id: 'resp_done', status: 'completed' } });
  expect(readWebSocketOutcome(message)).toEqual({ responseId: 'resp_done', stopReason: 'completed' });
});

it.each(['/v1/responses', '/backend-api/codex/responses'])('reads the incomplete reason from a %s stream', (route) => {
  const response = sse([
    { type: 'response.created', response: { status: 'in_progress' } },
    { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
  ]);
  expect(readOutcome(route, '{}', response)?.stopReason).toBe('max_output_tokens');
});

it('keeps request signals when the response is unreadable', () => {
  expect(readOutcome('/v1/messages', messages, 'data: {')).toEqual({ stopReason: null, toolErrors: 1, interrupted: true });
});
