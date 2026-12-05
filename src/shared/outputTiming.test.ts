import { expect, it } from 'vitest';
import { normalizeOutputTiming, parseOutputTiming } from './outputTiming';

const measured = {
  version: 1, status: 'measured', first_output_ms: 0, last_output_ms: 38.5, output_events: 2,
  first_event_ms: 0, terminal_ms: 45, usage_ms: 42, generated_tokens: 19, first_output_tokens: 7,
  interval_tokens: 12, interval_token_basis: 'cumulative_usage_delta', hidden_reasoning: 'present',
};
const noSample = { sampleTokens: null, sampleTokenBasis: null, sampleMs: null };

it('normalizes the wire event and samples the observed output interval', () => {
  expect(parseOutputTiming(measured)).toEqual({
    version: 1, status: 'measured', firstOutputMs: 0, lastOutputMs: 38.5, outputEvents: 2,
    firstEventMs: 0, terminalMs: 45, usageMs: 42, generatedTokens: 19, firstOutputTokens: 7,
    intervalTokens: 12, intervalTokenBasis: 'cumulative_usage_delta', intervalTokensReason: null,
    hiddenReasoning: 'present', hiddenReasoningTokens: null, sampleTokens: 12, sampleTokenBasis: 'exact', sampleMs: 38.5,
  });
});

it.each([
  { hidden: 'absent', generated: 100, reasoning: undefined, hiddenTokens: 0, tokens: 90 },
  { hidden: 'present', generated: 300, reasoning: 200, hiddenTokens: 200, tokens: 90 },
  { hidden: 'present', generated: 300, reasoning: undefined, hiddenTokens: null, tokens: null },
  { hidden: 'unknown', generated: 100, reasoning: 0, hiddenTokens: null, tokens: null },
])('apportions output tokens when hidden reasoning is accounted for (%j)', ({ hidden, generated, reasoning, hiddenTokens, tokens }) => {
  const timing = parseOutputTiming({
    ...measured, hidden_reasoning: hidden, generated_tokens: generated, output_events: 10,
    interval_token_basis: 'unavailable', interval_tokens: null, interval_tokens_reason: 'first_output_usage_unreported',
  }, reasoning);
  expect(timing).toMatchObject({ hiddenReasoningTokens: hiddenTokens,
    ...(tokens === null ? noSample : { sampleTokens: tokens, sampleTokenBasis: 'apportioned', sampleMs: 38.5 }) });
  expect(normalizeOutputTiming(JSON.parse(JSON.stringify(timing)))).toEqual(timing);
});

it.each(['single_chunk', 'no_output', 'incomplete', 'unsupported'])('keeps %s timing without a sample', (status) => {
  expect(parseOutputTiming({ ...measured, status, interval_tokens_reason: 'not_measured' }))
    .toMatchObject({ status, intervalTokensReason: 'not_measured', ...noSample });
});

it.each([{ version: 2 }, { status: 'future' }, { version: undefined }])('keeps unreadable timing present (%j)', (patch) => {
  expect(parseOutputTiming({ ...measured, ...patch })).toEqual({
    version: 'version' in patch ? patch.version ?? 0 : 1, status: 'unrecognized',
    firstOutputMs: null, lastOutputMs: null, outputEvents: null, firstEventMs: null, terminalMs: null,
    usageMs: null, generatedTokens: null, firstOutputTokens: null, intervalTokens: null,
    intervalTokenBasis: 'unavailable', intervalTokensReason: null, hiddenReasoning: 'unknown', hiddenReasoningTokens: null, ...noSample,
  });
});

it.each([undefined, null, 1, 'measured', []])('treats an absent or non-object value as legacy (%j)', (raw) => {
  expect(parseOutputTiming(raw)).toBeUndefined();
});

it.each([
  { interval_token_basis: 'unavailable' }, { interval_tokens: null }, { interval_tokens: 0 }, { interval_tokens: Infinity },
  { first_output_ms: null }, { first_output_ms: NaN }, { first_output_ms: 39 }, { first_output_ms: 38.5 },
  { last_output_ms: null }, { last_output_ms: Infinity },
])('requires usable tokens over a positive interval (%j)', (patch) => {
  expect(parseOutputTiming({ ...measured, ...patch })).toMatchObject(noSample);
});

it('discards invalid numeric fields and enums', () => {
  expect(parseOutputTiming({
    ...measured, first_event_ms: Infinity, terminal_ms: '45', output_events: 2.5, usage_ms: NaN,
    generated_tokens: Infinity, first_output_tokens: -2, interval_token_basis: 'future',
    interval_tokens_reason: 'future', hidden_reasoning: 'future',
  })).toMatchObject({
    firstEventMs: null, terminalMs: null, outputEvents: null, usageMs: null, generatedTokens: null, firstOutputTokens: null,
    intervalTokenBasis: 'unavailable', intervalTokensReason: null, hiddenReasoning: 'unknown', ...noSample,
  });
});

it.each([
  { reason: 'ambiguous_usage', basis: 'unavailable', interval: null },
  { reason: undefined, basis: 'cumulative_usage_delta', interval: 0 },
])('never apportions a reported zero or ambiguous usage delta (%j)', ({ reason, basis, interval }) => {
  expect(parseOutputTiming({ ...measured, hidden_reasoning: 'absent', generated_tokens: 100, output_events: 10,
    interval_token_basis: basis, interval_tokens: interval, ...(reason ? { interval_tokens_reason: reason } : {}) })).toMatchObject(noSample);
});

it('keeps signed offsets for every frame timestamp', () => {
  expect(parseOutputTiming({ ...measured, first_output_ms: -20, last_output_ms: 18.5, first_event_ms: -25, terminal_ms: -1, usage_ms: -2 }))
    .toMatchObject({ firstOutputMs: -20, lastOutputMs: 18.5, firstEventMs: -25, terminalMs: -1, usageMs: -2, sampleMs: 38.5 });
});
