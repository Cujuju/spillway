import { decodeSample, pooledTokPerSec, type DecodeTimingInput } from '@shared/decodeSpeed';
import type { OutputTiming } from '@shared/outputTiming';
import type { ActivityCounts } from '@shared/types';

export interface PooledSpeed { value: number | null; basis: 'measured' | 'estimated' | null; measured: number; estimated: number }

export function pooledSpeed(c: Pick<ActivityCounts, 'decodeCount' | 'decodeMs' | 'decodeTokens'
  | 'measuredDecodeCount' | 'measuredDecodeMs' | 'measuredDecodeTokens'>): PooledSpeed {
  const { measuredDecodeCount: measured, decodeCount: estimated } = c;
  if (measured > 0) return { value: pooledTokPerSec(c.measuredDecodeTokens, c.measuredDecodeMs), basis: 'measured', measured, estimated };
  if (estimated > 0) return { value: pooledTokPerSec(c.decodeTokens, c.decodeMs), basis: 'estimated', measured, estimated };
  return { value: null, basis: null, measured, estimated };
}

export interface RequestSpeed {
  value: number | null;
  basis: 'measured' | 'estimated' | null;
  tokenBasis: OutputTiming['sampleTokenBasis'];
  reason: string | null;
}

const timingReasons: Record<OutputTiming['status'], string> = {
  measured: 'No usable output timing',
  single_chunk: 'Single output chunk',
  no_output: 'No output',
  incomplete: 'Incomplete stream',
  unsupported: 'Not measured for this route',
  unrecognized: 'Unrecognized timing version',
};
const tokenReasons: Record<string, string> = {
  not_measured: 'Token count unavailable',
  first_output_usage_unreported: 'Token count unavailable: first output usage unreported',
  final_usage_unreported: 'Token count unavailable: final usage unreported',
  ambiguous_usage: 'Token count unavailable: ambiguous usage',
};

export function requestSpeed(e: DecodeTimingInput & { outputTiming?: OutputTiming | null }): RequestSpeed {
  const sample = decodeSample(e);
  const timing = e.outputTiming;
  if (sample) return {
    value: pooledTokPerSec(sample.tokens, sample.ms), basis: sample.basis,
    tokenBasis: timing?.sampleTokenBasis ?? null, reason: null,
  };
  const noSpeed = { value: null, basis: null, tokenBasis: null };
  if (!timing) return { ...noSpeed, reason: null };
  // Apportioning needs the hidden reasoning size; without it the interval's tokens are unknown.
  if (timing.status === 'measured' && timing.intervalTokenBasis === 'unavailable' && timing.generatedTokens !== null && timing.hiddenReasoningTokens === null) {
    return { ...noSpeed, reason: 'Token count unavailable: hidden reasoning size unknown' };
  }
  const tokenReason = timing.status === 'measured' && timing.intervalTokensReason !== null ? tokenReasons[timing.intervalTokensReason] : null;
  return { ...noSpeed, reason: tokenReason ?? timingReasons[timing.status] };
}
