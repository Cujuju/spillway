export const OUTPUT_TIMING_VERSION = 1;
const UNKNOWN_VERSION = 0;

export interface OutputTiming {
  version: number;
  status: 'measured' | 'single_chunk' | 'no_output' | 'incomplete' | 'unsupported' | 'unrecognized';
  firstOutputMs: number | null;
  lastOutputMs: number | null;
  outputEvents: number | null;
  firstEventMs: number | null;
  terminalMs: number | null;
  usageMs: number | null;
  generatedTokens: number | null;
  firstOutputTokens: number | null;
  intervalTokens: number | null;
  intervalTokenBasis: 'cumulative_usage_delta' | 'unavailable';
  intervalTokensReason: string | null;
  hiddenReasoning: 'present' | 'absent' | 'unknown';
  hiddenReasoningTokens: number | null;
  sampleTokens: number | null;
  sampleTokenBasis: 'exact' | 'apportioned' | null;
  sampleMs: number | null;
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const offset = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
const ms = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const count = (v: unknown): number | null => typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;

export function parseOutputTiming(raw: unknown, reasoningTokens?: number | null): OutputTiming | undefined {
  if (!record(raw)) return undefined;
  const hidden = raw.hidden_reasoning;
  return normalizeOutputTiming({
    version: raw.version, status: raw.status,
    firstOutputMs: raw.first_output_ms, lastOutputMs: raw.last_output_ms, outputEvents: raw.output_events,
    firstEventMs: raw.first_event_ms, terminalMs: raw.terminal_ms, usageMs: raw.usage_ms,
    generatedTokens: raw.generated_tokens, firstOutputTokens: raw.first_output_tokens, intervalTokens: raw.interval_tokens,
    intervalTokenBasis: raw.interval_token_basis, intervalTokensReason: raw.interval_tokens_reason, hiddenReasoning: hidden,
    hiddenReasoningTokens: hidden === 'absent' ? 0 : hidden === 'present' ? reasoningTokens : null,
  });
}

/** Validates stored timing and derives its sample from the observed fields. */
export function normalizeOutputTiming(raw: unknown): OutputTiming | undefined {
  if (!record(raw)) return undefined;
  const version = count(raw.version) ?? UNKNOWN_VERSION;
  const status = raw.status;
  if (version !== OUTPUT_TIMING_VERSION ||
    (status !== 'measured' && status !== 'single_chunk' && status !== 'no_output' && status !== 'incomplete' && status !== 'unsupported')) {
    return {
      version, status: 'unrecognized', firstOutputMs: null, lastOutputMs: null, outputEvents: null,
      firstEventMs: null, terminalMs: null, usageMs: null, generatedTokens: null, firstOutputTokens: null, intervalTokens: null,
      intervalTokenBasis: 'unavailable', intervalTokensReason: null, hiddenReasoning: 'unknown', hiddenReasoningTokens: null,
      sampleTokens: null, sampleTokenBasis: null, sampleMs: null,
    };
  }
  const firstOutputMs = offset(raw.firstOutputMs), lastOutputMs = offset(raw.lastOutputMs);
  const outputEvents = count(raw.outputEvents), generatedTokens = count(raw.generatedTokens);
  const intervalTokens = count(raw.intervalTokens);
  const intervalTokenBasis = raw.intervalTokenBasis === 'cumulative_usage_delta' ? raw.intervalTokenBasis : 'unavailable';
  const reason = raw.intervalTokensReason;
  const hidden = raw.hiddenReasoning;
  const hiddenReasoningTokens = count(raw.hiddenReasoningTokens);
  const span = firstOutputMs !== null && lastOutputMs !== null ? lastOutputMs - firstOutputMs : 0;
  let sampleTokens: number | null = null;
  let sampleTokenBasis: OutputTiming['sampleTokenBasis'] = null;
  if (status === 'measured' && span > 0) {
    if (intervalTokenBasis === 'cumulative_usage_delta' && intervalTokens !== null && intervalTokens > 0) {
      sampleTokens = intervalTokens;
      sampleTokenBasis = 'exact';
    } else if (generatedTokens !== null && outputEvents !== null && outputEvents >= 2 &&
      hiddenReasoningTokens !== null && generatedTokens > hiddenReasoningTokens) {
      sampleTokens = (generatedTokens - hiddenReasoningTokens) * (outputEvents - 1) / outputEvents;
      sampleTokenBasis = 'apportioned';
    }
  }
  return {
    version, status, firstOutputMs, lastOutputMs, outputEvents,
    firstEventMs: ms(raw.firstEventMs), terminalMs: ms(raw.terminalMs), usageMs: ms(raw.usageMs),
    generatedTokens, firstOutputTokens: count(raw.firstOutputTokens), intervalTokens, intervalTokenBasis,
    intervalTokensReason: reason === 'not_measured' || reason === 'first_output_usage_unreported' ||
      reason === 'final_usage_unreported' || reason === 'ambiguous_usage' ? reason : null,
    hiddenReasoning: hidden === 'present' || hidden === 'absent' ? hidden : 'unknown', hiddenReasoningTokens,
    sampleTokens, sampleTokenBasis, sampleMs: sampleTokens === null ? null : span,
  };
}
