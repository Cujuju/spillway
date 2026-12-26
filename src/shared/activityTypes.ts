import type { RequestSettings } from './requestSettings';
import type { ActivityScope } from './activityScope';
import type { TransportMetadata } from './activityTransport';
import type { OutputTiming } from './outputTiming';
import type { BillingTier } from './modelPrices';

/** Requests per Activity page load; the list fetches the next page as it scrolls. */
export const ACTIVITY_PAGE_SIZE = 500;
/** Long enough to average out an odd week, short enough to follow a schedule change within weeks. */
export const RHYTHM_LOOKBACK_DAYS = 21;

export const SESSION_KINDS = ['root', 'subagent', 'fork', 'compaction'] as const;
export type SessionKind = typeof SESSION_KINDS[number];
export const sessionKind = (v: unknown): SessionKind | null => typeof v === 'string' && SESSION_KINDS.includes(v as SessionKind) ? v as SessionKind : null;

/** Whether a request performed thinking: true/false when known, null when unreported. */
export function stepHasThinking(e: Pick<ActivityEvent, 'thinkingTokens' | 'hasThinking'>): boolean | null {
  if (e.hasThinking === true) return true;
  if (typeof e.thinkingTokens === 'number' && Number.isFinite(e.thinkingTokens)) return e.thinkingTokens > 0;
  if (e.hasThinking === false) return false;
  return null;
}

export interface RequestOutcome {
  /** Absent when read from a proxy capture, including existing #308 rows. */
  source?: 'client-log';
  /** Provider stop reason as sent: Anthropic stop_reason, chat finish_reason, Responses status (incomplete → incomplete_details.reason); null when unreadable. */
  stopReason: string | null;
  /** Tool results flagged is_error since the last assistant message; null when the route has no error flag. */
  toolErrors: number | null;
  /** The new user input carries Claude Code's "[Request interrupted by user" marker, or (Antigravity) a response since the last one was canceled; null outside /v1/messages. */
  interrupted: boolean | null;
  /** Wall time tools ran since the last completed response, parallel tools counted once; set only by Antigravity client logs. */
  toolWaitMs?: number | null;
}

/** One upstream attempt from the proxy's live event stream (GET /usage/events). */
export interface ActivityEvent extends TransportMetadata {
  turnKey?: string | null;
  /** Transient: stored once in request_settings, stripped from the stored event */
  requestSettings?: RequestSettings | null;
  thinkingTokens?: number | null;
  /** Whether the step emitted thinking when token counts are unavailable (e.g. Antigravity transcripts). */
  hasThinking?: boolean | null;
  clientVersion?: string | null;
  settingsHash?: string | null;
  /** Full inbound identity; absent on historical and metadata-only client imports. */
  traceId?: string | null;
  /** Outcome signals retained from a completed capture after body expiry. */
  outcome?: RequestOutcome | null;
  at: string;
  requestId: string;
  upstreamId: string | null;
  source: 'proxy' | 'client-log';
  /** Attempts of one credential selection share it. */
  selectionId: string | null;
  provider: string;
  model: string;
  /** Final upstream request model; model remains the client's requested model/alias. Older records omit it. */
  effectiveModel?: string | null;
  /** Effort observed after translation and payload configuration; absent/null means unknown. */
  reasoningEffort?: string | null;
  authIndex: string | null;
  /** Stable account digest (SHA-256 of [provider, email]) or 'api-key'; absent when unkeyed or legacy. */
  accountKey?: string;
  stream: boolean;
  failed: boolean;
  /** Upstream HTTP status of the attempt when the proxy reported one, failed or successful. */
  statusCode: number | null;
  rateLimitHeaders?: Record<string, string>;
  error: string | null;
  latencyMs: number | null;
  /** Time to first token; null when not measured (non-streaming or failed). */
  ttftMs: number | null;
  outputTiming?: OutputTiming;
  inputTokens: number;
  outputTokens: number;
  /** Cache reads. Claude counts them apart from input; OpenAI includes them in input. */
  cachedTokens: number;
  /** Cache writes; Claude counts them apart from input, OpenAI includes them. */
  cacheWriteTokens: number;
  cacheWrite1hTokens?: number | null;
  cacheWriteLongTokens?: number | null;
  tier?: BillingTier | null;
  /** The client conversation as the proxy keys it ("claude:<session uuid>"); null when the client sent none. */
  sessionId: string | null;
  parentSessionId?: string | null;
  sessionKind?: SessionKind | null;
  /** Account of this conversation's previous attempt on the same model, when it was another one: the prompt cache started over. */
  movedFrom: string | null;
  /** The client's User-Agent header, naming the program that sent the request; null when it sent none. */
  userAgent: string | null;
  /** clientName(userAgent), set when received; null for requests recorded before clients were. */
  client: string | null;
  /** Folder URI of the conversation's project, from client logs (a worktree counts as its repository); absent when unknown. */
  workspace?: string | null;
}

/** An attempt as stored. `id` follows the order Spillway recorded attempts and pages the list. */
export interface StoredActivityEvent extends ActivityEvent {
  id: number;
}

export interface ActivityPageQuery {
  /** A smaller first read can fill the viewport. Defaults to and never exceeds ACTIVITY_PAGE_SIZE. */
  limit?: number;
  /** Local day, YYYY-MM-DD; null for every stored day. */
  day: string | null;
  failedOnly: boolean;
  scope: ActivityScope;
  /** Return attempts older than this id; null for the newest. */
  before: number | null;
}

/** Newest first. */
export interface ActivityPage {
  events: StoredActivityEvent[];
  more: boolean;
}

/** One stored day for the Requests list's section header. */
/** Client-log requests since the proxy could first be matched, per client: how many the proxy also saw. */
export interface ProxyCoverage {
  /** Epoch ms of the first proxy record with a session or response ID; null before there is one. */
  since: number | null;
  clients: { provider: string; client: string | null; requests: number; viaProxy: number }[];
}

export interface ActivityDaySummary extends Pick<ActivityCounts, 'requests' | 'failed' | 'costUsd' | 'unpricedRequests'> {
  /** Local day, YYYY-MM-DD. */
  day: string;
  /** Newest attempt counted. Live attempts above it add to the summary. */
  newestId: number;
}

/** Summed requests, tokens and list-price cost (src/shared/modelPrices.ts). */
export interface ActivityCounts {
  requests: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  /** Cost had every prompt token been billed at the uncached input rate. */
  uncachedCostUsd: number;
  /** Requests whose model has no known price; their cost is not in `costUsd`. */
  unpricedRequests: number;
  /** Mergeable successful-attempt timing observations; missing measurements never contribute a zero sample. */
  latencyCount: number;
  latencySumMs: number;
  ttftCount: number;
  ttftSumMs: number;
  /** Legacy estimates. */
  decodeCount: number;
  decodeMs: number;
  decodeTokens: number;
  measuredDecodeCount: number;
  measuredDecodeMs: number;
  measuredDecodeTokens: number;
  /** Requests counted with the share fields below; totals recorded before they existed have none. */
  detailRequests: number;
  /** Cost of the `detailRequests`: the denominator for failed and tier cost shares. */
  detailCostUsd: number;
  thinkingTokens: number;
  /** Output tokens of requests whose thinking count is known: the denominator for `thinkingTokens`. */
  thinkingOutputTokens: number;
  fastRequests: number;
  flexRequests: number;
  fastCostUsd: number;
  flexCostUsd: number;
  failedCostUsd: number;
}

/** Requests and tokens for one local day, account, model and client; kept after that day's request log expires. */
export interface ActivityDayTotal extends ActivityCounts {
  effectiveModel?: string | null;
  reasoningEffort?: string | null;
  source?: ActivityEvent['source'];
  /** Local calendar day, YYYY-MM-DD. */
  day: string;
  provider: string;
  authIndex: string | null;
  model: string;
  /** Null for requests without a client, including every request before clients were recorded. */
  client: string | null;
}

export interface ActivityBucketSnapshot { held: ActivityBucket[]; forecast: ActivityBucket[]; watermark: number }
export interface ActivityBucketDelta { watermark: number; buckets: ActivityBucket[] }

/** Activity for one local hour, account, model and client. */
export interface ActivityBucket extends ActivityCounts {
  effectiveModel?: string | null;
  reasoningEffort?: string | null;
  source?: ActivityEvent['source'];
  /** Start of the local hour, epoch ms. With `wholeDay`, local midnight. */
  start: number;
  /** The day's request log has expired, so only its daily total remains. */
  wholeDay: boolean;
  provider: string;
  authIndex: string | null;
  model: string;
  client: string | null;
}
