import { expect, it } from 'vitest';
import { emptyDecodeCounts } from '@shared/activityCounts';
import { normalizeOutputTiming, OUTPUT_TIMING_VERSION } from '@shared/outputTiming';
import { pooledSpeed, requestSpeed } from './streamSpeed';

const counts = { ...emptyDecodeCounts(), decodeCount: 20, decodeTokens: 2_000, decodeMs: 10_000 };
const legacy = { stream: true, failed: false, outputTokens: 100, ttftMs: 500, latencyMs: 1_000 };
const timing = { version: OUTPUT_TIMING_VERSION, status: 'measured', firstOutputMs: 500, lastOutputMs: 700 };
const unreported = { ...timing, generatedTokens: 100, outputEvents: 10, intervalTokensReason: 'first_output_usage_unreported' };

it('uses measured totals when present, otherwise legacy totals', () => {
  expect(pooledSpeed({ ...counts, measuredDecodeCount: 3, measuredDecodeTokens: 100, measuredDecodeMs: 2_000 }))
    .toEqual({ value: 50, basis: 'measured', measured: 3, estimated: 20 });
  expect(pooledSpeed(counts)).toEqual({ value: 200, basis: 'estimated', measured: 0, estimated: 20 });
  expect(pooledSpeed(emptyDecodeCounts())).toEqual({ value: null, basis: null, measured: 0, estimated: 0 });
});

it('reports each request speed with its basis', () => {
  const outputTiming = normalizeOutputTiming({ ...timing, intervalTokens: 10, intervalTokenBasis: 'cumulative_usage_delta' });
  const apportioned = normalizeOutputTiming({ ...unreported, hiddenReasoning: 'absent', hiddenReasoningTokens: 0 });
  expect(requestSpeed({ ...legacy, outputTiming })).toEqual({ value: 50, basis: 'measured', tokenBasis: 'exact', reason: null });
  expect(requestSpeed({ ...legacy, outputTiming: apportioned }))
    .toEqual({ value: 450, basis: 'measured', tokenBasis: 'apportioned', reason: null });
  expect(requestSpeed(legacy)).toEqual({ value: 200, basis: 'estimated', tokenBasis: null, reason: null });
  expect(requestSpeed({ ...legacy, stream: false })).toEqual({ value: null, basis: null, tokenBasis: null, reason: null });
});

it.each([
  [{ status: 'single_chunk' }, 'Single output chunk'],
  [{ status: 'no_output' }, 'No output'],
  [{ status: 'incomplete' }, 'Incomplete stream'],
  [{ status: 'unsupported' }, 'Not measured for this route'],
  [{ intervalTokensReason: 'final_usage_unreported' }, 'Token count unavailable: final usage unreported'],
  [{ ...unreported, hiddenReasoning: 'present' }, 'Token count unavailable: hidden reasoning size unknown'],
  [{ version: OUTPUT_TIMING_VERSION + 1 }, 'Unrecognized timing version'],
])('explains timing without a sample (%j)', (patch, reason) => {
  const outputTiming = normalizeOutputTiming({ ...timing, ...patch });
  expect(requestSpeed({ ...legacy, outputTiming })).toEqual({ value: null, basis: null, tokenBasis: null, reason });
});
