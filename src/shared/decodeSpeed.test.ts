import { expect, it } from 'vitest';
import { decodeSample, pooledTokPerSec, requestTokPerSec, type DecodeTimingInput } from './decodeSpeed';

const timing: DecodeTimingInput = { source: 'proxy', stream: true, failed: false, outputTokens: 25, latencyMs: 900, ttftMs: 500 };

it('estimates stream throughput after the reported TTFT', () => {
  expect(decodeSample(timing)).toEqual({ tokens: 25, ms: 400 });
  expect(requestTokPerSec(timing)).toBe(62.5);
});

it('includes streams with less than 100 ms after the reported TTFT', () => {
  const event = { ...timing, outputTokens: 12, latencyMs: 580 };
  expect(decodeSample(event)).toEqual({ tokens: 12, ms: 80 });
  expect(requestTokPerSec(event)).toBe(150);
});

it.each([
  { stream: false, outputTokens: 120, latencyMs: 750, ttftMs: 250 }, { failed: null },
  { source: 'client-log' }, { failed: true }, { outputTokens: undefined }, { outputTokens: 0 }, { outputTokens: Infinity },
  { latencyMs: null }, { latencyMs: Infinity }, { latencyMs: 500 }, { latencyMs: 499 },
  { ttftMs: null }, { ttftMs: 0 }, { ttftMs: NaN },
] satisfies Partial<DecodeTimingInput>[])('rejects ineligible stream throughput samples %j', (patch) => {
  const event = { ...timing, ...patch };
  expect(decodeSample(event)).toBeNull();
  expect(requestTokPerSec(event)).toBeNull();
});

it('pools tokens over the sum of sampled intervals', () => {
  expect(pooledTokPerSec(25 + 75, 400 + 1600, 2)).toBe(50);
  expect(pooledTokPerSec(100, 2000)).toBe(50);
  expect(pooledTokPerSec(1, 50)).toBe(20);
});

it.each([[0, 100, 1], [Infinity, 100, 1], [25, 0, 1], [25, NaN, 1], [25, 100, 0], [25, 100, Infinity]])(
  'rejects invalid pooled totals (%s, %s, %s)', (tokens, ms, count) => {
    expect(pooledTokPerSec(tokens, ms, count)).toBeNull();
  },
);
