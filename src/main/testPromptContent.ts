import type { ArchiveDetail } from '@shared/archive';
import type { ContextMessage, ContextSample } from '@shared/thinkingTest';
import { containsCredential, object } from './evalCaseCodec';
import { assembleResponse, TEST_ROUTES } from './thinkingTestCodec';

export const JUDGE_DATA_CHARS = 128_000;
const PROMPT_CHARS = JUDGE_DATA_CHARS / 2;
export const NOT_RECORDED = 'no body recorded (the proxy did not deliver it)';
export type TestExchange = Pick<ArchiveDetail, 'method' | 'path' | 'format' | 'state' | 'request' | 'requestCut' | 'requestDecoded' | 'requestEncoding' | 'previewOnly'> & Partial<Pick<ArchiveDetail, 'status' | 'response' | 'responseCut' | 'responseDecoded' | 'responseEncoding' | 'sessionId' | 'traceId'>>;
const CLIENT_NOTICES = [
  /^(?:Delegated task |Update on (?:delegated task |pull request #\d+ )|Note: the T3 server restarted)/i,
  /^Continue (?:from )?where you left off\.(?:$| Your last turn)/i,
  /^(?:\[Request interrupted|<task-notification>|<local-command-|<command-(?:name|message)>|<teammate-message|\[T3 Code)/i,
];
const NO_PROMPT = 'no standalone user text in the recorded request';

export function promptText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw new Error(NO_PROMPT);
  return content.map(block => {
    if (!object(block) || !['text', 'input_text'].includes(String(block.type)) || typeof block.text !== 'string') throw new Error(NO_PROMPT);
    return block.text;
  }).join('\n');
}

function requestBody(d: TestExchange | null, contextual = false) {
  if (!d) throw new Error(NOT_RECORDED);
  if (d.format === 'websocket') throw new Error('WebSocket request');
  if (!d.request || d.state !== 'complete' || d.requestCut || d.previewOnly) throw new Error('body incomplete');
  if (d.method !== 'POST' || !TEST_ROUTES.includes(d.path)) throw new Error('unsupported request route');
  if (!d.requestDecoded && !['', 'identity'].includes(d.requestEncoding)) throw new Error('body encoding unsupported');
  let body: unknown;
  try { body = JSON.parse(d.request); } catch { throw new Error('body incomplete'); }
  if (!object(body)) throw new Error('body incomplete');
  if (contextual && (body.previous_response_id || body.conversation)) throw new Error('context depends on earlier server state');
  return d.path.includes('responses') ? body.input : body.messages;
}

/** Never fall back to a previous prompt for tool continuations or attachments. */
export function capturedPrompt(d: TestExchange | null): string {
  const input = requestBody(d);
  const responses = d?.path.includes('responses');
  const last = Array.isArray(input) ? input.at(-1) : undefined;
  const text = responses && typeof input === 'string' ? input
    : object(last) && last.role === 'user' ? promptText(last.content) : '';
  return standalonePrompt(text);
}

export function standalonePrompt(text: string): string {
  const prompt = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim();
  if (!prompt || /^(?:<environment_context>|<user_instructions>|# AGENTS\.md instructions for )/i.test(prompt)) throw new Error(NO_PROMPT);
  if (prompt.length > PROMPT_CHARS) throw new Error('prompt too long to grade in full');
  if (CLIENT_NOTICES.some(pattern => pattern.test(prompt))) throw new Error('automated client message');
  if (/<assistant_citation|\[assistant-quote-\d+\]|<t3_context\b|\[Attached image|Untrusted captured-window data/i.test(prompt)) throw new Error('prompt includes attached context');
  if (containsCredential(prompt)) throw new Error('possible credential in prompt');
  return prompt;
}

const UNSAFE = 'unverifiable text or attached context';
export const INCOMPLETE_OUTCOME = 'missing or incomplete final answer';
export const AMBIGUOUS = 'ambiguous task or conversation boundary';
export const MISSING_HISTORY = 'no complete preceding exchange';
export interface ExtractedTask { prompt: string; context: ContextSample }

function visibleText(content: unknown, assistant: boolean) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw new Error(UNSAFE);
  const parts: string[] = [];
  for (const block of content) {
    if (!object(block)) throw new Error(UNSAFE);
    if (assistant && (block.type === 'thinking' || block.type === 'redacted_thinking')) continue;
    if ((block.type !== 'text' && block.type !== (assistant ? 'output_text' : 'input_text')) || typeof block.text !== 'string') throw new Error(UNSAFE);
    parts.push(block.text);
  }
  return parts.join('\n');
}

export function checkedText(content: unknown, assistant = false) {
  const text = standalonePrompt(visibleText(content, assistant));
  if (/<\/?(?:system|developer|environment_context|user_instructions|command[-_]|local-command|think|reasoning|tool[-_]|attachment|task-notification|teammate-message)|\[Request interrupted|\[T3 Code|# AGENTS\.md instructions for /i.test(text)) throw new Error(UNSAFE);
  return text;
}

/** Require one complete preceding exchange. Never splice across a gap or shorten a message. */
export function contextTask(messages: ContextMessage[], prompt: string, outcome: string): ExtractedTask {
  if (!messages.length) throw new Error(MISSING_HISTORY);
  if (JSON.stringify({ messages, prompt, outcome }).length > JUDGE_DATA_CHARS) throw new Error('context and answer too long to review in full');
  return { prompt, context: { messages, outcome } };
}

function finalAnswer(d: TestExchange) {
  if (!d.response || d.responseCut || (d.status !== undefined && (d.status < 200 || d.status >= 300)) ||
    (!d.responseDecoded && !['', 'identity'].includes(d.responseEncoding ?? ''))) throw new Error(INCOMPLETE_OUTCOME);
  let data;
  try { data = assembleResponse(d.response); } catch { throw new Error(INCOMPLETE_OUTCOME); }
  if (!object(data) || data.error || data.incomplete_details) throw new Error(INCOMPLETE_OUTCOME);
  if (d.path === '/v1/messages') {
    if (data.stop_reason !== 'end_turn' || (data.role && data.role !== 'assistant')) throw new Error(INCOMPLETE_OUTCOME);
    return checkedText(data.content, true);
  }
  if (d.path === '/v1/chat/completions') {
    const choice = Array.isArray(data.choices) && data.choices.length === 1 && data.choices[0];
    const message = choice?.message;
    if (choice?.finish_reason !== 'stop' || !message || (message.role && message.role !== 'assistant') || message.refusal || message.function_call || message.tool_calls?.length) throw new Error(INCOMPLETE_OUTCOME);
    return checkedText(message.content, true);
  }
  if (data.status !== 'completed' || !Array.isArray(data.output)) throw new Error(INCOMPLETE_OUTCOME);
  const items = data.output.filter(item => item?.type !== 'reasoning');
  const message = items[0];
  if (items.length !== 1 || message?.type !== 'message' || message.role !== 'assistant' || (message.status && message.status !== 'completed') || message.phase === 'commentary') throw new Error(INCOMPLETE_OUTCOME);
  return checkedText(message.content, true);
}

function isMessage(item: unknown, role: string): item is Record<string, unknown> {
  return object(item) && item.role === role && (item.type === undefined || item.type === 'message') && !item.tool_calls && !item.function_call &&
    !item.refusal && (!item.status || item.status === 'completed') && item.phase !== 'commentary';
}

/** A continuation must complete named calls and contain no additional task. */
function toolContinuation(items: unknown[]) {
  const pending = new Set<string>();
  let completed = false;
  const call = (id: unknown) => {
    if (typeof id !== 'string' || !id || pending.has(id)) throw new Error(AMBIGUOUS);
    pending.add(id);
  };
  const result = (id: unknown) => {
    if (typeof id !== 'string' || !pending.delete(id)) throw new Error(AMBIGUOUS);
    completed = true;
  };
  for (const item of items) {
    if (!object(item)) throw new Error(AMBIGUOUS);
    if (!item.role && item.type === 'reasoning') continue;
    if (!item.role && item.type === 'function_call') call(item.call_id);
    else if (!item.role && item.type === 'function_call_output') result(item.call_id);
    else if (item.role === 'tool') result(item.tool_call_id);
    else if (item.role === 'assistant' && Array.isArray(item.tool_calls) && item.tool_calls.length) {
      for (const tool of item.tool_calls) call(tool?.id);
    } else if (item.role === 'assistant' && Array.isArray(item.content) && item.content.some(b => b?.type === 'tool_use')) {
      for (const block of item.content) if (block?.type === 'tool_use') call(block.id);
    } else if (item.role === 'user' && Array.isArray(item.content) && item.content.length && item.content.every(b => b?.type === 'tool_result')) {
      for (const block of item.content) result(block.tool_use_id);
    } else throw new Error(AMBIGUOUS);
  }
  if (!completed || pending.size) throw new Error(AMBIGUOUS);
}

export function capturedContext(first: TestExchange, last = first): ExtractedTask {
  const input = requestBody(first, true);
  if (!Array.isArray(input)) throw new Error(MISSING_HISTORY);
  const task = input.at(-1);
  if (!isMessage(task, 'user')) throw new Error(AMBIGUOUS);
  const prompt = checkedText(task.content);
  if (first !== last) {
    const final = requestBody(last, true);
    if (first.path !== last.path || !Array.isArray(final) || final.length <= input.length ||
        JSON.stringify(final.slice(0, input.length)) !== JSON.stringify(input)) throw new Error(AMBIGUOUS);
    toolContinuation(final.slice(input.length));
  }
  const prior = input.slice(0, -1).filter(item => item?.type !== 'reasoning' && item?.role !== 'system' && item?.role !== 'developer');
  const answer = prior.at(-1);
  const start = prior.findLastIndex(item => isMessage(item, 'user') && !(Array.isArray(item.content) && item.content.some(b => b?.type === 'tool_result')));
  const user = prior[start];
  if (!isMessage(answer, 'assistant') || !isMessage(user, 'user')) throw new Error(MISSING_HISTORY);
  if (start < prior.length - 2) toolContinuation(prior.slice(start + 1, -1));
  return contextTask([{ role: 'user', text: checkedText(user.content) }, { role: 'assistant', text: checkedText(answer.content, true) }], prompt, finalAnswer(last));
}
