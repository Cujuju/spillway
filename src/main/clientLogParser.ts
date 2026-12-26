import { parseRequestSettings, type RequestSettings } from '@shared/requestSettings';
import { requestSettingsHash } from './requestSettings';
import { createHash } from 'node:crypto';
import { clientName } from '@shared/activityScope';
import type { ActivityEvent, RequestOutcome, SessionKind } from '@shared/types';
import type { ClientLogProvider } from './clientLogPaths';
import { hasInterrupt } from './requestOutcome';
import type { AgyConversation } from './antigravityConversation';
import { readAntigravityRecord, type AntigravityRecord } from './clientLogAntigravity';

export interface LogContext {
  version?: string;
  effort?: string;
  settings?: Record<string, RequestSettings | null>;
  session?: string;
  /** Legacy Codex session string preserved for fallback requestId hashes so subagent replays deduplicate. */
  hashSession?: string;
  parentSession?: string;
  sessionKind?: SessionKind;
  /** The conversation whose history this Codex rollout starts with a copy of. */
  copied?: CodexOwner;
  model?: string;
  client?: string;
  /** Folder the conversation started in; later `cd`s don't move it to another project. */
  workspace?: string;
  authIndex?: string | null;
  turn?: string;
  total?: string;
  pendingRecord?: string;
  pendingSnapshot?: { usage: string; identity: string; at: string };
  pendingToolErrors?: number;
  pendingInterrupted?: boolean;
  outcome?: { message: string } & RequestOutcome;
}
type CodexOwner = Pick<LogContext, 'session' | 'parentSession' | 'sessionKind' | 'client' | 'version'>;
type Json = Record<string, any>;
export { splitAntigravityModelEffort } from './clientLogAntigravity';
const tokens = (n: unknown): number => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
const usageTotal = (u: Json | undefined): string | undefined => u ? JSON.stringify([u.input_tokens, u.cached_input_tokens, u.cache_write_input_tokens ?? 0, u.output_tokens, u.reasoning_output_tokens ?? 0]) : undefined;
const text = (v: unknown): string | null => typeof v === 'string' && v.length > 0 ? v : null;
const isClaudeToolResult = (content: unknown): boolean => Array.isArray(content)
  && content.some((block) => typeof block === 'object' && block !== null && (block as Json).type === 'tool_result');
const hasClaudeThinkingBlock = (content: unknown): boolean => Array.isArray(content)
  && content.some((block) => typeof block === 'object' && block !== null && ((block as Json).type === 'thinking' || (block as Json).type === 'redacted_thinking'));

function claudeOutcome(context: LogContext, message: string, rawStopReason: unknown): RequestOutcome {
  const stopReason = typeof rawStopReason === 'string' ? rawStopReason : null;
  if (context.outcome?.message !== message) {
    context.outcome = {
      message, stopReason, toolErrors: context.pendingToolErrors ?? 0, interrupted: context.pendingInterrupted ?? false,
    };
    context.pendingToolErrors = undefined;
    context.pendingInterrupted = undefined;
  } else {
    context.outcome.stopReason ??= stopReason;
  }
  const { stopReason: resolvedStopReason, toolErrors, interrupted } = context.outcome;
  return { source: 'client-log', stopReason: resolvedStopReason, toolErrors, interrupted };
}

function codexOwner(p: Json): CodexOwner {
  const client = clientName(text(p.originator)) ?? undefined;
  const version = text(p.cli_version) ?? undefined;
  const ownId = text(p.id);
  const metaSession = text(p.session_id);
  const subagent = p.source && typeof p.source === 'object' && p.source.subagent && typeof p.source.subagent === 'object' ? (p.source.subagent as Json) : null;
  const forkedFrom = text(p.forked_from_id);
  const own = ownId ?? metaSession ?? undefined;
  if (subagent) {
    const parent = text(subagent.thread_spawn?.parent_thread_id) ?? (metaSession && metaSession !== own ? metaSession : null);
    return { client, version, session: own, parentSession: parent && parent !== own ? parent : undefined, sessionKind: 'subagent' };
  }
  if (forkedFrom) return { client, version, session: own, parentSession: forkedFrom !== own ? forkedFrom : undefined, sessionKind: 'fork' };
  const session = metaSession ?? ownId ?? undefined;
  return { client, version, session, parentSession: undefined, sessionKind: session ? 'root' : undefined };
}

const UUID_V7 = /^[\da-f]{8}-[\da-f]{4}-7/;
/** Codex turn and thread ids are time-ordered UUIDs, so a turn older than its own thread came with copied history. */
const inCopiedTurn = ({ copied, turn, session }: LogContext): boolean =>
  !!copied && !!turn && !!session && UUID_V7.test(turn) && UUID_V7.test(session) && turn < session;

/** Stateful per-file parser; context is checkpointed alongside the byte offset. No prompt or response text is retained. */
export function parseClientLine(line: string, provider: ClientLogProvider, context: LogContext, conversation: AgyConversation | null = null): ActivityEvent | null {
  const r = parseLogRecord(line);
  return r ? parseClientRecord(r, provider, context, conversation) : null;
}

/** One log line as a JSON object; null when it is not one. */
export function parseLogRecord(line: string): Json | null {
  try {
    const r: unknown = JSON.parse(line);
    return r && typeof r === 'object' ? r as Json : null;
  } catch { return null; }
}

/** parseClientLine for a parsed record; `conversation` is agy's database for Antigravity transcripts, when readable. */
export function parseClientRecord(r: Json, provider: ClientLogProvider, context: LogContext, conversation: AgyConversation | null = null): ActivityEvent | null {
  let usage: Json | undefined;
  let upstreamId: string | null = null;
  let identity: string;
  let at: string | null = text(r.timestamp);
  let explicitHasThinking: boolean | null = null;
  let agy: AntigravityRecord | null = null;
  let copiedRecord = false;
  if (provider === 'claude') {
    if (r.type === 'api-request') {
      const value = parseRequestSettings(r.params);
      if (typeof r.params?.model === 'string') context.settings = { ...context.settings, [r.params.model]: value };
      return null;
    }
    context.version = text(r.version) ?? context.version;
    context.workspace ??= text(r.cwd) ?? undefined;
    if (r.type === 'user') {
      const content = r.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool_result' && block.is_error === true) context.pendingToolErrors = (context.pendingToolErrors ?? 0) + 1;
          if (block?.type === 'text' && hasInterrupt(block.text)) context.pendingInterrupted = true;
        }
      } else if (hasInterrupt(content)) context.pendingInterrupted = true;
      if (r.isMeta !== true && r.isCompactSummary !== true && !isClaudeToolResult(content)) {
        context.turn = text(r.promptId) ?? text(r.uuid) ?? text(r.timestamp) ?? context.turn;
      } else if (!context.turn) {
        context.turn = text(r.promptId) ?? undefined;
      }
      return null;
    }
    context.effort = text(r.perTurnEffort) ?? text(r.effort) ?? undefined;
    if (r.type !== 'assistant' || !r.message?.usage || r.message.model === '<synthetic>') return null;
    usage = r.message.usage;
    upstreamId = text(r.message.id);
    if (!upstreamId) return null;
    const rawSession = text(r.sessionId);
    const agentId = text(r.agentId);
    if (rawSession && (r.isSidechain === true || agentId)) {
      const subId = agentId ?? 'sidechain';
      context.session = `${rawSession}:agent:${subId}`;
      context.parentSession = rawSession;
      context.sessionKind = subId.startsWith('acompact') || r.isCompactSummary === true ? 'compaction' : 'subagent';
    } else {
      context.session = rawSession ?? undefined;
      context.parentSession = undefined;
      context.sessionKind = rawSession ? 'root' : undefined;
    }
    context.model = text(r.message.model) ?? undefined;
    context.client = 'claude-cli';
    if (hasClaudeThinkingBlock(r.message.content)) explicitHasThinking = true;
    identity = `${upstreamId}:${text(r.requestId) ?? ''}`;
  } else if (provider === 'antigravity') {
    agy = readAntigravityRecord(r, context, conversation, at);
    if (!agy) return null;
    ({ usage, upstreamId, identity, at, explicitHasThinking } = agy);
  } else {
    const p = r.payload;
    if (!p || typeof p !== 'object') return null;
    if (r.type === 'session_meta' || r.type === 'turn_context') context.workspace ??= text(p.cwd) ?? undefined;
    if (r.type === 'session_meta') {
      context.hashSession = text(p.session_id) ?? text(p.id) ?? undefined;
      // Only the first describes this rollout; later ones arrive with copied history.
      const owner = codexOwner(p);
      if (!context.sessionKind) Object.assign(context, owner);
      else if (owner.session !== context.session) context.copied = owner;
    }
    if (r.type === 'turn_context') {
      context.effort = text(p.effort) ?? undefined;
      context.model = text(p.model) ?? context.model;
      context.turn = text(p.turn_id) ?? undefined;
    }
    if (r.type === 'token_usage_record' && p.usage) {
      usage = p.usage;
      upstreamId = text(p.response_id);
      const recordSession = text(p.session_id);
      context.hashSession = recordSession ?? context.hashSession;
      context.turn = text(p.turn_id) ?? context.turn;
      // Subagent and copied records carry the parent's session_id; keep the rollout's own thread id.
      if (!context.session || (context.sessionKind === 'root' && !inCopiedTurn(context))) context.session = recordSession ?? context.session;
      // A fork's own records name the fork, so this also finds copied ones whose turn ids have no time order.
      copiedRecord = context.sessionKind === 'fork' && !!recordSession && recordSession !== context.session && recordSession === context.copied?.session;
      const signature = usageTotal(usage)!;
      const previous = context.pendingSnapshot;
      const paired = previous?.usage === signature && Date.parse(r.timestamp) <= Date.parse(previous.at);
      identity = paired ? previous.identity : upstreamId ?? `${context.hashSession ?? context.session}:${context.turn}:${r.timestamp}`;
      context.pendingRecord = paired ? undefined : signature;
      context.pendingSnapshot = undefined;
    } else {
      if (r.type !== 'event_msg' || p.type !== 'token_count' || !p.info?.last_token_usage) return null;
      // Codex emits unchanged last_token_usage again on rate-limit updates and after token_usage_record.
      const total = usageTotal(p.info.total_token_usage);
      if (total && context.total === total) return null;
      context.total = total;
      usage = p.info.last_token_usage;
      const signature = usageTotal(usage)!;
      if (context.pendingRecord === signature) {
        context.pendingRecord = undefined;
        return null;
      }
      context.pendingRecord = undefined;
      upstreamId = text(p.response_id) ?? text(p.info.response_id) ?? text(r.response_id);
      identity = upstreamId ?? `${context.hashSession ?? context.session}:${context.turn}:${total ?? r.timestamp}`;
      context.pendingSnapshot = { usage: signature, identity, at: r.timestamp };
    }
  }
  if (!at || !Number.isFinite(Date.parse(at)) || !context.model || !usage) return null;
  const outcome = provider === 'claude' && upstreamId ? claudeOutcome(context, upstreamId, r.message.stop_reason) : undefined;
  const settings = provider === 'claude' ? context.settings?.[context.model] ?? null : null;
  const thinking = provider === 'claude' ? usage.output_tokens_details?.thinking_tokens : usage.reasoning_output_tokens;
  const thinkingTokens = typeof thinking === 'number' && Number.isFinite(thinking) && thinking >= 0 ? thinking : null;
  const hasThinking = thinkingTokens !== null ? thinkingTokens > 0 || explicitHasThinking === true : explicitHasThinking;
  const write1h = provider === 'claude' ? usage.cache_creation?.ephemeral_1h_input_tokens : undefined;
  const sessionPrefix = provider === 'antigravity' ? 'agy' : provider;
  const owner = copiedRecord || inCopiedTurn(context) ? context.copied! : context;
  const session = agy?.session?.id ?? owner.session;
  const parentSession = agy?.session?.parent ?? owner.parentSession;
  const parentSessionId = parentSession && parentSession !== session ? `${sessionPrefix}:${parentSession}` : null;
  const resolvedKind: SessionKind | null = agy?.session?.kind ?? owner.sessionKind ?? (parentSessionId ? 'subagent' : session ? 'root' : null);
  return {
    thinkingTokens, hasThinking,
    clientVersion: provider === 'claude' ? text(r.version) : owner.version ?? null, settingsHash: settings ? requestSettingsHash(settings) : null,
    ...(settings ? { requestSettings: settings } : {}),
    ...(outcome ? { outcome } : {}),
    at, requestId: `client-log:${provider}:${createHash('sha256').update(identity).digest('hex')}`,
    upstreamId, turnKey: context.turn ? `${sessionPrefix}:${context.turn}` : null, source: 'client-log', selectionId: null, provider, model: context.model,
    effectiveModel: null, reasoningEffort: context.effort ?? null, parentSessionId, sessionKind: resolvedKind,
    authIndex: context.authIndex ?? null, stream: true, failed: false, statusCode: null, error: null, latencyMs: null, ttftMs: null,
    inputTokens: tokens(usage.input_tokens), outputTokens: tokens(usage.output_tokens),
    cachedTokens: tokens(provider === 'claude' ? usage.cache_read_input_tokens : usage.cached_input_tokens),
    cacheWriteTokens: tokens(provider === 'claude' ? usage.cache_creation_input_tokens : usage.cache_write_input_tokens),
    cacheWrite1hTokens: typeof write1h === 'number' && Number.isFinite(write1h) && write1h >= 0 ? write1h : null,
    tier: provider === 'claude' && (usage.speed === 'fast' || usage.speed === 'standard') ? usage.speed : null,
    sessionId: session ? `${sessionPrefix}:${session}` : null,
    movedFrom: null, userAgent: null, client: owner.client ?? null,
    ...(context.workspace ? { workspace: context.workspace } : {}),
    ...agy?.extras,
  };
}
