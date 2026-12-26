import type { OutputTiming } from './outputTiming';

export const MS_PER_SECOND = 1000;
export const STREAM_SPEED_HELP = 'Measured speed uses tokens emitted between the first and last output events. With legacy proxy data, estimated speed divides reported output tokens by the time from reported TTFT to request completion.';

export interface DecodeTimingInput {
  source?: 'proxy' | 'client-log';
  stream?: boolean | null;
  failed?: boolean | null;
  outputTokens?: number | null;
  latencyMs: number | null;
  ttftMs: number | null;
  outputTiming?: Pick<OutputTiming, 'sampleTokens' | 'sampleMs'> | null;
}

export interface DecodeSample { tokens: number; ms: number; basis: 'measured' | 'estimated' }

const positiveFinite = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

export function decodeSample(e: DecodeTimingInput): DecodeSample | null {
  const { source, stream, failed, outputTokens, latencyMs, ttftMs, outputTiming } = e;
  if (source === 'client-log' || stream !== true || failed !== false) return null;
  if (outputTiming) {
    const { sampleTokens: tokens, sampleMs: ms } = outputTiming;
    return tokens !== null && ms !== null ? { tokens, ms, basis: 'measured' } : null;
  }
  if (!positiveFinite(outputTokens) || !positiveFinite(latencyMs) || !positiveFinite(ttftMs)) return null;
  const ms = latencyMs - ttftMs;
  return ms > 0 ? { tokens: outputTokens, ms, basis: 'estimated' } : null;
}

export function requestTokPerSec(e: DecodeTimingInput): number | null {
  const sample = decodeSample(e);
  return sample === null ? null : (sample.tokens * MS_PER_SECOND) / sample.ms;
}

export function pooledTokPerSec(tokens: number, ms: number, count?: number): number | null {
  return positiveFinite(tokens) && positiveFinite(ms) && (count === undefined || positiveFinite(count))
    ? (tokens * MS_PER_SECOND) / ms : null;
}
