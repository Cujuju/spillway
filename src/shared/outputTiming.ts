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
  sampleTokens: number | null;
  sampleMs: number | null;
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const ms = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const count = (v: unknown): number | null => typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;

export function parseOutputTiming(raw: unknown): OutputTiming | undefined {
  if (!record(raw)) return undefined;
  return normalizeOutputTiming({
    version: raw.version, status: raw.status,
    firstOutputMs: raw.first_output_ms, lastOutputMs: raw.last_output_ms, outputEvents: raw.output_events,
    firstEventMs: raw.first_event_ms, terminalMs: raw.terminal_ms, usageMs: raw.usage_ms,
    generatedTokens: raw.generated_tokens, firstOutputTokens: raw.first_output_tokens, intervalTokens: raw.interval_tokens,
    intervalTokenBasis: raw.interval_token_basis, intervalTokensReason: raw.interval_tokens_reason, hiddenReasoning: raw.hidden_reasoning,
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
      intervalTokenBasis: 'unavailable', intervalTokensReason: null, hiddenReasoning: 'unknown', sampleTokens: null, sampleMs: null,
    };
  }
  const firstOutputMs = ms(raw.firstOutputMs), lastOutputMs = ms(raw.lastOutputMs);
  const intervalTokens = count(raw.intervalTokens);
  const intervalTokenBasis = raw.intervalTokenBasis === 'cumulative_usage_delta' ? raw.intervalTokenBasis : 'unavailable';
  const reason = raw.intervalTokensReason;
  const hidden = raw.hiddenReasoning;
  const sampleMs = status === 'measured' && intervalTokenBasis === 'cumulative_usage_delta' &&
    intervalTokens !== null && intervalTokens > 0 && firstOutputMs !== null && lastOutputMs !== null && lastOutputMs > firstOutputMs
    ? lastOutputMs - firstOutputMs : null;
  return {
    version, status, firstOutputMs, lastOutputMs, outputEvents: count(raw.outputEvents),
    firstEventMs: ms(raw.firstEventMs), terminalMs: ms(raw.terminalMs), usageMs: ms(raw.usageMs),
    generatedTokens: count(raw.generatedTokens), firstOutputTokens: count(raw.firstOutputTokens), intervalTokens, intervalTokenBasis,
    intervalTokensReason: reason === 'not_measured' || reason === 'first_output_usage_unreported' ||
      reason === 'final_usage_unreported' || reason === 'ambiguous_usage' ? reason : null,
    hiddenReasoning: hidden === 'present' || hidden === 'absent' ? hidden : 'unknown',
    sampleTokens: sampleMs === null ? null : intervalTokens, sampleMs,
  };
}
