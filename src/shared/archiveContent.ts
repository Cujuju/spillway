import type { CaptureFrame } from './archive';

const SEARCH_TEXT_CHARS = 4 * 1024 * 1024;
const unescapeJson = (text: string): string => text.replace(/\\(?:u[\da-fA-F]{4}|[nrt"\\/bf])/g, (s) => JSON.parse(`"${s}"`));
function deltaText(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const r = value as Record<string, unknown>;
  if (typeof r.delta === 'string') return r.delta;
  if (r.delta && typeof r.delta === 'object') {
    const delta = r.delta as Record<string, unknown>;
    if (typeof delta.text === 'string') return delta.text;
    if (typeof delta.content === 'string') return delta.content;
    if (typeof delta.partial_json === 'string') return delta.partial_json;
  }
  if (Array.isArray(r.choices)) return r.choices.map(deltaText).join('');
  return '';
}
function packets(text: string): unknown[] {
  try { return [JSON.parse(text)]; }
  catch { /* HTTP event streams contain one JSON payload per data block. */ }
  const result: unknown[] = [];
  for (const block of text.split(/\r?\n\r?\n/).slice(0, 10_000)) {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') continue;
    try { result.push(JSON.parse(data)); }
    catch { /* Partial/truncated packets remain searchable as their raw prefix. */ }
  }
  return result;
}
/** Decodes JSON escapes and joins streamed reply deltas. A long reply leaves the request at least half of the limit. */
export function archiveSearchText(request: string, response: string, frames: CaptureFrame[] = []): string {
  const side = (direction: CaptureFrame['direction'], body: string) =>
    unescapeJson(frames.length ? frames.filter((f) => f.direction === direction).map((f) => f.payload).join('\n') : body);
  const sent = side('request', request);
  const reply = `${readableStreamText(response, frames.filter((f) => f.direction === 'response'))}\n${side('response', response)}`;
  return `${reply.slice(0, Math.max(SEARCH_TEXT_CHARS / 2, SEARCH_TEXT_CHARS - sent.length - 1))}\n${sent}`.slice(0, SEARCH_TEXT_CHARS);
}
export function readableStreamText(text: string, frames: CaptureFrame[] = []): string {
  const values = frames.length ? frames.flatMap((f) => packets(f.payload)) : packets(text);
  return values.map(deltaText).join('');
}
