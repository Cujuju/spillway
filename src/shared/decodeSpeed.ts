export const MS_PER_SECOND = 1000;
export const STREAM_SPEED_HELP = 'Provider-reported output tokens divided by (total latency − reported TTFT) in seconds. Timing boundaries and token counts vary by provider.';

export interface DecodeTimingInput {
  source?: 'proxy' | 'client-log';
  stream?: boolean | null;
  failed?: boolean | null;
  outputTokens?: number | null;
  latencyMs: number | null;
  ttftMs: number | null;
}

export interface DecodeSample { tokens: number; ms: number }

const positiveFinite = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Estimates stream throughput from provider usage and proxy timing. */
export function decodeSample(e: DecodeTimingInput): DecodeSample | null {
  const { source, stream, failed, outputTokens, latencyMs, ttftMs } = e;
  if (source === 'client-log' || stream !== true || failed !== false) return null;
  if (!positiveFinite(outputTokens) || !positiveFinite(latencyMs) || !positiveFinite(ttftMs)) return null;
  const ms = latencyMs - ttftMs;
  return ms > 0 ? { tokens: outputTokens, ms } : null;
}

export function requestTokPerSec(e: DecodeTimingInput): number | null {
  const sample = decodeSample(e);
  return sample === null ? null : (sample.tokens * MS_PER_SECOND) / sample.ms;
}

export function pooledTokPerSec(tokens: number, ms: number, count?: number): number | null {
  return positiveFinite(tokens) && positiveFinite(ms) && (count === undefined || positiveFinite(count))
    ? (tokens * MS_PER_SECOND) / ms : null;
}
