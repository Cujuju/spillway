import type { RequestOutcome } from '@shared/types';
import { object } from './evalCaseCodec';
import { SseParser } from './sse';
import { assembleResponse, TEST_ROUTES } from './thinkingTestCodec';

const INTERRUPT_MARKER = '[Request interrupted by user';
const hasInterrupt = (text: unknown): boolean => typeof text === 'string' && text.includes(INTERRUPT_MARKER);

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

function readStopReason(route: string, response: string): string | null {
  try {
    let reason: unknown;
    if (route === '/v1/messages') reason = readMessageStopReason(response);
    else {
      const data = assembleResponse(response);
      if (route === '/v1/chat/completions') reason = data.choices?.[0]?.finish_reason;
      else reason = data.status === 'incomplete' ? data.incomplete_details?.reason : data.status;
    }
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
