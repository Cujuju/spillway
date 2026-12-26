import type { ActivityEvent, SessionKind } from '@shared/types';
import {
  awaitsStep, conversationOnlySteps, consistentUsage, CORTEX_STEP_STATUS, CORTEX_STEP_TYPE, stepsSincePreviousResponse, stepTiming, turnStart, verifiedStep,
  CONVERSATION_ONLY_STATUSES, type AgyConversation, type AgyStep,
} from './antigravityConversation';

type Json = Record<string, any>;
/** Context fields this module reads and sets; the parser's LogContext carries them across lines. */
export interface AntigravityContext { session?: string; model?: string; effort?: string; client?: string; turn?: string }

const ANTIGRAVITY_EFFORT_SUFFIX = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;
/**
 * Splits Antigravity's effort suffix ("gemini-4-neon-high" → model + "high"). agy records no thinking level (thinking_level and
 * its overrides stay unset), so the model name's suffix is the only source.
 */
export function splitAntigravityModelEffort(raw: string): { model: string; effort: string | null } {
  const trimmed = raw.trim();
  const match = ANTIGRAVITY_EFFORT_SUFFIX.exec(trimmed);
  return match ? { model: match[1]!, effort: match[2]!.toLowerCase() } : { model: trimmed, effort: null };
}

/** agy writes the Model enum name when it has no variant name for the code ("MODEL_PLACEHOLDER_M532"). */
export const isAntigravityPlaceholderModel = (model: string): boolean => model.startsWith('MODEL_PLACEHOLDER_');

const STEP_TYPES: Record<string, number> = { PLANNER_RESPONSE: CORTEX_STEP_TYPE.PLANNER_RESPONSE, CHECKPOINT: CORTEX_STEP_TYPE.CHECKPOINT };
const STATUS_NAMES = new Map<number, string>(Object.entries(CORTEX_STEP_STATUS).map(([name, value]) => [value, name]));
const TYPE_NAMES = new Map<number, string>(Object.entries(STEP_TYPES).map(([name, value]) => [value, name]));
/** Compaction requests get the `:agent:` child session form under the conversation, like Claude Code's compaction agents. */
export const CHECKPOINT_SESSION_SUFFIX = ':agent:checkpoint';
const SECOND_MS = 1000;

const tokens = (n: unknown): number => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
const text = (v: unknown): string | null => typeof v === 'string' && v.length > 0 ? v : null;
const stepIndexOf = (r: Json): number | null => typeof r.step_index === 'number' && Number.isFinite(r.step_index) ? r.step_index : null;
/** The transcript's created_at: whole seconds, UTC. */
const transcriptTime = (ms: number) => new Date(Math.floor(ms / SECOND_MS) * SECOND_MS).toISOString().replace('.000Z', 'Z');

export interface AntigravityRecord {
  usage: Json;
  upstreamId: string | null;
  identity: string;
  at: string;
  explicitHasThinking: boolean | null;
  session?: { id: string; parent: string; kind: SessionKind };
  /** Fields from agy's conversation database; set only when the step verified against the transcript. */
  extras: Partial<Pick<ActivityEvent, 'ttftMs' | 'latencyMs' | 'failed' | 'error' | 'outcome' | 'workspace'>>;
}

function resolveModel(raw: string | null, step: AgyStep | null, conversation: AgyConversation | null, context: AntigravityContext, type: number): { model: string; effort: string | null } | null {
  if (raw && !isAntigravityPlaceholderModel(raw)) return splitAntigravityModelEffort(raw);
  const code = step?.usage?.modelCode;
  const named = code ? conversation?.modelNames.get(code) : undefined;
  if (named) return splitAntigravityModelEffort(named);
  // Compaction runs on the conversation's planner model: 193 of 193 local checkpoints carried the preceding response's code.
  if (type === CORTEX_STEP_TYPE.CHECKPOINT && context.model) return { model: context.model, effort: context.effort ?? null };
  return raw ? splitAntigravityModelEffort(raw) : null;
}

function databaseExtras(step: AgyStep, conversation: AgyConversation): AntigravityRecord['extras'] {
  const since = stepsSincePreviousResponse(conversation, step);
  const done = step.status === CORTEX_STEP_STATUS.DONE || step.status === CORTEX_STEP_STATUS.CLEARED;
  const failed = step.status === CORTEX_STEP_STATUS.ERROR;
  const name = STATUS_NAMES.get(step.status);
  return {
    ...stepTiming(step), failed, error: failed ? step.error ?? `CORTEX_STEP_STATUS_${name}` : null,
    outcome: { source: 'client-log', stopReason: done ? null : `CORTEX_STEP_STATUS_${name}`, toolErrors: since.toolErrors, interrupted: since.interrupted, toolWaitMs: since.toolWaitMs },
  };
}

/** A transcript model line whose step the database doesn't hold finished yet, so a later read may add its fields. */
export function awaitsConversation(r: Json, conversation: AgyConversation | null): boolean {
  const index = stepIndexOf(r);
  return index !== null && STEP_TYPES[r.type as string] !== undefined
    && (typeof r.input_tokens === 'number' || typeof r.output_tokens === 'number') && awaitsStep(conversation, index);
}

/** A transcript line that isn't a model response, such as user input or a tool result: a request may follow it. */
export const expectsResponse = (r: Json): boolean => STEP_TYPES[r.type as string] === undefined;

/** Reads one transcript record (or one synthesized from the database); null when it carries no usage. Updates `context`. */
export function readAntigravityRecord(r: Json, context: AntigravityContext, conversation: AgyConversation | null, fallbackAt: string | null): AntigravityRecord | null {
  if (r.type === 'USER_INPUT') {
    if (r.source !== 'SYSTEM') {
      const idx = stepIndexOf(r);
      const turn = idx !== null ? String(idx) : text(r.created_at) ?? text(r.timestamp);
      if (turn) context.turn = turn;
    }
    return null;
  }
  const type = STEP_TYPES[r.type as string];
  if (type === undefined || (typeof r.input_tokens !== 'number' && typeof r.output_tokens !== 'number')) return null;
  const index = stepIndexOf(r);
  const transcript = { input: tokens(r.input_tokens), output: tokens(r.output_tokens), cacheRead: tokens(r.cache_read_tokens) };
  const step = index !== null ? verifiedStep(conversation, index, type, transcript) : null;
  const status = CORTEX_STEP_STATUS[r.status as keyof typeof CORTEX_STEP_STATUS];
  // Other finished statuses only count when the database confirms them; transcripts write DONE only.
  if (status !== CORTEX_STEP_STATUS.DONE && !(step && step.status === status && CONVERSATION_ONLY_STATUSES.has(status))) return null;
  const at = text(r.created_at) ?? fallbackAt;
  const resolved = resolveModel(text(r.model), step, conversation, context, type);
  if (!resolved || !at) return null;
  context.model = resolved.model;
  context.effort = resolved.effort ?? undefined;
  context.client = context.client ?? 'antigravity';
  // Antigravity logs uncached input apart from cache_read_tokens; normalize to total prompt tokens to match proxy/Gemini accounting.
  const usage = {
    input_tokens: transcript.input + transcript.cacheRead,
    cached_input_tokens: transcript.cacheRead,
    cache_write_input_tokens: 0,
    output_tokens: transcript.output,
    reasoning_output_tokens: step ? step.usage!.thinking : r.thinking_tokens,
  };
  const upstreamId = text(r.response_id) ?? text(r.request_id);
  return {
    usage, upstreamId, at,
    identity: upstreamId ?? `${context.session ?? ''}:${index ?? ''}:${at}`,
    explicitHasThinking: type === CORTEX_STEP_TYPE.PLANNER_RESPONSE ? typeof r.thinking === 'string' && r.thinking.trim().length > 0 : null,
    ...(type === CORTEX_STEP_TYPE.CHECKPOINT && context.session
      ? { session: { id: `${context.session}${CHECKPOINT_SESSION_SUFFIX}`, parent: context.session, kind: 'compaction' as const } } : {}),
    extras: { ...(conversation?.workspace ? { workspace: conversation.workspace } : {}), ...(step && conversation ? databaseExtras(step, conversation) : {}) },
  };
}

/**
 * Database-only finished model steps (canceled, interrupted, failed) as transcript-shaped records, so they share its request
 * identity. Each uses its own turn; `context` is restored.
 */
export function conversationOnlyRecords<T>(conversation: AgyConversation, context: AntigravityContext, read: (r: Json) => T | null): T[] {
  const { turn, model, effort } = context;
  const out: T[] = [];
  try {
    for (const s of conversationOnlySteps(conversation)) {
      if (s.createdMs === null || !consistentUsage(s.usage!)) continue;
      const start = turnStart(conversation, s);
      context.turn = start !== null ? String(start) : turn;
      const event = read({
        step_index: s.index, type: TYPE_NAMES.get(s.type), status: STATUS_NAMES.get(s.status), source: 'MODEL', created_at: transcriptTime(s.createdMs),
        input_tokens: s.usage!.input, cache_read_tokens: s.usage!.cacheRead, output_tokens: s.usage!.output,
      });
      if (event) out.push(event);
    }
  } finally { Object.assign(context, { turn, model, effort }); }
  return out;
}
