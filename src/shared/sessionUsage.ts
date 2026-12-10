/** Usage, cost and implied quota of an explicit session set plus every descendant session (#293). */
import type { ActivityCounts } from './types';

/** Agent API discovery file in the data folder: `{ url, pid, token }`, rewritten each launch, removed on quit (docs/agent-api.md). */
export const AGENT_API_FILE = 'agent-api.json';
export interface AgentApiDiscovery { url: string; pid: number; token: string }
export const SESSION_USAGE_PATH = '/v1/session-usage';

/** Bounds one query's index lookups; an A/B ledger asks for a handful of root sessions. */
export const MAX_SESSION_SET = 256;

/**
 * Root sessions, as Activity records them (`claude:<uuid>`, `codex:<thread id>`).
 * Deliberately not an `ActivityScope` field: hourly totals aren't keyed by session, so totals-based views couldn't honour it.
 */
export interface SessionSetQuery { sessions: string[] }

/** `complete`: all retained. `expired`: some requests aged out. `unknown`: a root has no record. Totals only when complete. */
export type SessionSetStatus = 'complete' | 'expired' | 'unknown';

/** Raw `inputTokens` keeps each provider's meaning (#420); the added fields mean the same for every provider, so they add across providers (#547). */
export interface SessionCounts extends ActivityCounts {
  /** Prompt tokens neither read from nor written to cache. */
  uncachedInputTokens: number;
  /** Every prompt token the model read, cached or not. */
  promptTokens: number;
}

export interface SessionUsage {
  sessionId: string;
  /** The queried root this session descends from (itself for a root). */
  root: string;
  /** Recorded parent link; null for a root or an `:agent:` subagent recorded without one. */
  parentSessionId: string | null;
  firstAt: string;
  lastAt: string;
  counts: SessionCounts;
}

export interface ModelUsage { provider: string; model: string; effort: string | null; counts: SessionCounts }

/** Estimated share of one account's quota window: the set's cost there ÷ the window's implied $ per 100%. */
export interface QuotaShare {
  authIndex: string;
  provider: string;
  windowKey: string;
  bucket: 'fiveHour' | 'weekly';
  costUsd: number;
  usdPerFull: number;
  percent: number;
}

export interface SessionSetReport {
  status: SessionSetStatus;
  /** When the report was read; requests still queued for the database aren't in it. */
  asOf: string;
  /** Oldest local day whose requests are all retained; a pending prune's days never count. Null when none. */
  retainedFrom: string | null;
  roots: { sessionId: string; found: boolean; descendants: number }[];
  /** Every retained session in the closure, roots first. */
  sessions: SessionUsage[];
  /** Requests of the set that are counted in Activity's totals but whose details aged out. */
  expired: { requests: number; costUsd: number; sessions: string[] };
  /** Null unless `complete`. */
  total: SessionCounts | null;
  /** Null unless `complete`. */
  byModel: ModelUsage[] | null;
  /** Null unless `complete`. Estimates; per bucket, cost with no account or no window estimate is in `unestimatedCostUsd`. */
  quota: { shares: QuotaShare[]; unestimatedCostUsd: Record<QuotaShare['bucket'], number> } | null;
}

/** Input arrives untyped over HTTP; null when it isn't 1..MAX_SESSION_SET nonempty strings. */
export function normalizeSessionSetQuery(raw: unknown): SessionSetQuery | null {
  const sessions = (raw as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(sessions) || !sessions.every((s) => typeof s === 'string')) return null;
  const unique = [...new Set((sessions as string[]).map((s) => s.trim()).filter(Boolean))];
  return unique.length >= 1 && unique.length <= MAX_SESSION_SET ? { sessions: unique } : null;
}
