import type { RequestOutcome } from '@shared/types';
import { object } from './evalCaseCodec';
import { SseParser } from './sse';
import { assembleResponse, TEST_ROUTES } from './thinkingTestCodec';

const INTERRUPT_MARKER = '[Request interrupted by user';
export const hasInterrupt = (text: unknown): boolean => typeof text === 'string' && text.includes(INTERRUPT_MARKER);

function readMessageStopReason(response: string): unknown {
  if (response.trimStart().startsWith('{')) {
    const data: unknown = JSON.parse(response);
    return object(data) ? data.stop_reason : null;
  }
  for (const { data } of new SseParser().push(response).reverse()) {
    if (!data || data === '[DONE]') continue;
    const event: unknown = JSON.parse(data);
    if (object(event) && event.type === 'message_delta') return object(event.delta) ? event.delta.stop_reason : null;
  }
  return null;
}

function responsesStopReason(data: unknown): unknown {
  if (!object(data)) return null;
  if (data.status !== 'incomplete') return data.status;
  return object(data.incomplete_details) ? data.incomplete_details.reason : null;
}

function isTerminalResponse(type: unknown): boolean {
  return type === 'response.completed' || type === 'response.done' || type === 'response.incomplete' || type === 'response.failed';
}

export function readWebSocketOutcome(message: string): { responseId: string; stopReason: string | null } | null {
  try {
    const event: unknown = JSON.parse(message);
    if (!object(event) || !isTerminalResponse(event.type) || !object(event.response)) return null;
    const responseId = event.response.id;
    if (typeof responseId !== 'string' || !responseId) return null;
    const reason = responsesStopReason(event.response);
    return { responseId, stopReason: typeof reason === 'string' ? reason : null };
  } catch { return null; }
}

function readResponsesStopReason(response: string): unknown {
  if (response.trimStart().startsWith('{')) return responsesStopReason(JSON.parse(response));
  for (const { data } of new SseParser().push(response).reverse()) {
    if (!data || data === '[DONE]') continue;
    const event: unknown = JSON.parse(data);
    if (!object(event)) continue;
    if (isTerminalResponse(event.type)) {
      return responsesStopReason(event.response);
    }
  }
  return null;
}

function readStopReason(route: string, response: string): string | null {
  try {
    let reason: unknown;
    if (route === '/v1/messages') reason = readMessageStopReason(response);
    else if (route === '/v1/chat/completions') reason = assembleResponse(response).choices?.[0]?.finish_reason;
    else reason = readResponsesStopReason(response);
    return typeof reason === 'string' ? reason : null;
  } catch { return null; }
}

export function readOutcome(route: string, request: string, response: string): RequestOutcome | null {
  if (!TEST_ROUTES.includes(route)) return null;
  let body: unknown;
  try { body = JSON.parse(request); } catch { return null; }
  const stopReason = readStopReason(route, response);
  if (route !== '/v1/messages') return { stopReason, toolErrors: null, interrupted: null };

  let toolErrors = 0;
  let interrupted = false;
  const messages = object(body) && Array.isArray(body.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message: unknown = messages[i];
    if (!object(message)) continue;
    if (message.role === 'assistant') break;
    if (message.role !== 'user') continue;
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!object(block)) continue;
        if (block.type === 'tool_result' && block.is_error === true) toolErrors++;
        if (block.type === 'text' && hasInterrupt(block.text)) interrupted = true;
      }
    } else if (hasInterrupt(message.content)) interrupted = true;
  }
  return { stopReason, toolErrors, interrupted };
}
