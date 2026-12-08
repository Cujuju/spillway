import Database from 'better-sqlite3-multiple-ciphers';
import { fileStamp } from './antigravityParents';
import { clientLogKey } from './clientLogPaths';
import { readFields, wireMessage, wireString, wireTimeMs, wireUint, type WireFields } from './protobufWire';

/*
 * agy's per-conversation SQLite (`conversations/<id>.db`). Field numbers and enum values come from the protobuf
 * descriptors embedded in agy.exe (package exa.cortex_pb / exa.codeium_common_pb); names match agy's OTel export.
 */

/** CortexStepStatus. */
export const CORTEX_STEP_STATUS = { DONE: 3, INVALID: 4, CLEARED: 5, CANCELED: 6, ERROR: 7, INTERRUPTED: 12 } as const;
/** CortexStepType values Spillway reads; tool steps are recognized by their tool call, not their type. */
export const CORTEX_STEP_TYPE = { USER_INPUT: 14, PLANNER_RESPONSE: 15, CHECKPOINT: 23 } as const;
/** CortexStepSource.SYSTEM: agy-injected user input that starts no turn. */
const CORTEX_STEP_SOURCE_SYSTEM = 5;
/** CortexStepMetadata. */
const STEP = { CREATED_AT: 1, SOURCE: 3, TOOL_CALL: 4, VIEWABLE_AT: 6, FINISHED_GENERATING_AT: 7, COMPLETED_AT: 8, MODEL_USAGE: 9, STARTED_AT: 32 } as const;
/** ModelUsageStats. */
const USAGE = { MODEL: 1, INPUT_TOKENS: 2, OUTPUT_TOKENS: 3, CACHE_READ_TOKENS: 5, THINKING_OUTPUT_TOKENS: 9, RESPONSE_OUTPUT_TOKENS: 10 } as const;
/** ChatToolCall.name. */
const TOOL_CALL_NAME = 2;
/** CortexErrorDetails. */
const ERROR = { USER_ERROR_MESSAGE: 1, SHORT_ERROR: 2 } as const;
/** ExecutorMetadata.cascade_config → CascadeConfig.planner_config → CascadePlannerConfig.{plan_model, model_name}. */
const EXECUTOR_CASCADE_CONFIG = 10, CASCADE_PLANNER_CONFIG = 1, PLANNER_PLAN_MODEL = 1, PLANNER_MODEL_NAME = 28;
/** CortexTrajectoryMetadata.workspaces[0].workspace_folder_absolute_uri, else workspace_uris[0]. */
const TRAJECTORY_WORKSPACES = 1, WORKSPACE_FOLDER_URI = 1, TRAJECTORY_WORKSPACE_URIS = 7;

const STEPS_SQL = 'SELECT idx, step_type AS type, status, metadata, error_details AS error FROM steps ORDER BY idx';
const EXECUTOR_SQL = 'SELECT data FROM executor_metadata';
const TRAJECTORY_SQL = 'SELECT data FROM trajectory_metadata_blob';

export interface AgyUsage {
  modelCode: number | null;
  input: number;
  output: number;
  cacheRead: number;
  thinking: number;
  /** Visible output; output = thinking + responseOutput when reported. */
  responseOutput: number | null;
}

export interface AgyStep {
  index: number;
  type: number;
  status: number;
  source: number | null;
  createdMs: number | null;
  startedMs: number | null;
  /** viewable_at: the first streamed token. */
  firstTokenMs: number | null;
  /** finished_generating_at: the stream's end. */
  streamEndMs: number | null;
  completedMs: number | null;
  usage: AgyUsage | null;
  toolName: string | null;
  error: string | null;
}

export interface AgyConversation {
  steps: ReadonlyMap<number, AgyStep>;
  /** Steps by ascending index. */
  order: readonly AgyStep[];
  /** ModelUsageStats.model code → variant name ("gemini-4-neon-high"), from executor metadata. */
  modelNames: ReadonlyMap<number, string>;
  /** Workspace folder URI agy recorded for the conversation. */
  workspace: string | null;
}

const positive = (ms: number | null) => (ms !== null && ms > 0 ? ms : null);

function readUsage(fields: WireFields): AgyUsage | null {
  const usage = wireMessage(fields, STEP.MODEL_USAGE);
  if (!usage) return null;
  return {
    modelCode: wireUint(usage, USAGE.MODEL),
    input: wireUint(usage, USAGE.INPUT_TOKENS) ?? 0,
    output: wireUint(usage, USAGE.OUTPUT_TOKENS) ?? 0,
    cacheRead: wireUint(usage, USAGE.CACHE_READ_TOKENS) ?? 0,
    thinking: wireUint(usage, USAGE.THINKING_OUTPUT_TOKENS) ?? 0,
    responseOutput: wireUint(usage, USAGE.RESPONSE_OUTPUT_TOKENS),
  };
}

function readError(blob: Buffer | null): string | null {
  if (!blob) return null;
  try {
    const fields = readFields(blob);
    return wireString(fields, ERROR.SHORT_ERROR) ?? wireString(fields, ERROR.USER_ERROR_MESSAGE);
  } catch { return null; }
}

/** One step; a malformed metadata blob leaves its fields null rather than failing the conversation. */
export function readStep(row: { idx: number; type: number; status: number; metadata: Buffer | null; error: Buffer | null }): AgyStep {
  const step: AgyStep = { index: row.idx, type: row.type, status: row.status, source: null, createdMs: null, startedMs: null,
    firstTokenMs: null, streamEndMs: null, completedMs: null, usage: null, toolName: null, error: readError(row.error) };
  if (!row.metadata) return step;
  try {
    const m = readFields(row.metadata);
    const tool = wireMessage(m, STEP.TOOL_CALL);
    return { ...step, source: wireUint(m, STEP.SOURCE), createdMs: positive(wireTimeMs(m, STEP.CREATED_AT)),
      startedMs: positive(wireTimeMs(m, STEP.STARTED_AT)), firstTokenMs: positive(wireTimeMs(m, STEP.VIEWABLE_AT)),
      streamEndMs: positive(wireTimeMs(m, STEP.FINISHED_GENERATING_AT)), completedMs: positive(wireTimeMs(m, STEP.COMPLETED_AT)),
      usage: readUsage(m), toolName: tool ? wireString(tool, TOOL_CALL_NAME) : null };
  } catch { return step; }
}

/** Adds executor metadata's plan model → variant name. */
export function readModelName(blob: Buffer, into: Map<number, string>): void {
  try {
    const cascade = wireMessage(readFields(blob), EXECUTOR_CASCADE_CONFIG);
    const planner = cascade && wireMessage(cascade, CASCADE_PLANNER_CONFIG);
    const code = planner && wireUint(planner, PLANNER_PLAN_MODEL);
    const name = planner && wireString(planner, PLANNER_MODEL_NAME);
    if (code && name) into.set(code, name);
  } catch { /* A malformed row names no model. */ }
}

export function readWorkspace(blob: Buffer | null): string | null {
  if (!blob) return null;
  try {
    const fields = readFields(blob);
    const workspace = wireMessage(fields, TRAJECTORY_WORKSPACES);
    return (workspace && wireString(workspace, WORKSPACE_FOLDER_URI)) ?? wireString(fields, TRAJECTORY_WORKSPACE_URIS);
  } catch { return null; }
}

function loadConversation(file: string): AgyConversation {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const order = (db.prepare(STEPS_SQL).all() as Parameters<typeof readStep>[0][]).map(readStep);
    const modelNames = new Map<number, string>();
    for (const row of db.prepare(EXECUTOR_SQL).all() as { data: Buffer | null }[]) if (row.data) readModelName(row.data, modelNames);
    const trajectory = db.prepare(TRAJECTORY_SQL).get() as { data: Buffer | null } | undefined;
    return { steps: new Map(order.map((s) => [s.index, s])), order, modelNames, workspace: readWorkspace(trajectory?.data ?? null) };
  } finally { db.close(); }
}

/** One import reads one conversation at a time; holding every conversation would keep each step of every log in memory. */
let cached: { key: string; stamp: string; conversation: AgyConversation } | undefined;

/** Reads agy's conversation database read-only, cached by file and WAL stamp; null when missing or unreadable (retried next import). */
export async function readAntigravityConversation(file: string): Promise<AgyConversation | null> {
  const stamp = await fileStamp(file);
  if (!stamp) return null;
  const key = clientLogKey(file);
  if (cached?.key === key && cached.stamp === stamp) return cached.conversation;
  try {
    const conversation = loadConversation(file);
    cached = { key, stamp, conversation };
    return conversation;
  } catch { return null; }
}

const FINISHED_STATUSES: ReadonlySet<number> = new Set(Object.values(CORTEX_STEP_STATUS));
/**
 * True while the database may still gain this step's usage. agy writes the transcript line, then finished status and
 * usage together, then the next step. Null: unreadable or absent.
 */
export function awaitsStep(conversation: AgyConversation | null, index: number): boolean {
  if (!conversation) return true;
  const step = conversation.steps.get(index);
  if (step && FINISHED_STATUSES.has(step.status)) return false;
  return (conversation.order.at(-1)?.index ?? -1) <= index;
}

export interface TranscriptUsage { input: number; output: number; cacheRead: number }

/** A model step's usage, accepted only when it repeats the transcript's counts and adds up; otherwise null, so a format change reads as unknown. */
export function verifiedStep(conversation: AgyConversation | null, index: number, type: number, transcript: TranscriptUsage): AgyStep | null {
  const step = conversation?.steps.get(index);
  const u = step?.usage;
  if (!step || !u || step.type !== type) return null;
  if (u.input !== transcript.input || u.output !== transcript.output || u.cacheRead !== transcript.cacheRead) return null;
  return consistentUsage(u) ? step : null;
}

/** Thinking is part of output; when visible output is reported, the two add up to it. */
export const consistentUsage = (u: AgyUsage): boolean => u.thinking <= u.output && (u.responseOutput === null || u.thinking + u.responseOutput === u.output);

/** Time to first token and total time of a model step, from its own timestamps; null when unordered or missing. */
export function stepTiming(step: AgyStep): { ttftMs: number | null; latencyMs: number | null } {
  const start = step.createdMs;
  const end = step.streamEndMs ?? step.completedMs;
  const ttft = start !== null && step.firstTokenMs !== null && step.firstTokenMs >= start ? step.firstTokenMs - start : null;
  const latency = start !== null && end !== null && end >= start ? end - start : null;
  return { ttftMs: ttft, latencyMs: latency !== null && (ttft === null || latency >= ttft) ? latency : null };
}

const isModelStep = (s: AgyStep) => s.type === CORTEX_STEP_TYPE.PLANNER_RESPONSE || s.type === CORTEX_STEP_TYPE.CHECKPOINT;
const completedResponse = (s: AgyStep) => isModelStep(s) && (s.status === CORTEX_STEP_STATUS.DONE || s.status === CORTEX_STEP_STATUS.CLEARED);
const failedTool = (s: AgyStep) => s.status === CORTEX_STEP_STATUS.ERROR || s.status === CORTEX_STEP_STATUS.INVALID;
const cutOff = (s: AgyStep) => s.status === CORTEX_STEP_STATUS.CANCELED || s.status === CORTEX_STEP_STATUS.INTERRUPTED;

/** Union length of [start, end] intervals, so parallel tools count once. */
function coveredMs(intervals: [number, number][]): number {
  let total = 0, end = -Infinity;
  for (const [s, e] of intervals.sort((a, b) => a[0] - b[0])) {
    if (e <= end) continue;
    total += e - Math.max(s, end);
    end = e;
  }
  return total;
}

/** Tools and cut-off responses between the previous completed model response and this step, like Claude's tool results since the last assistant message. */
export function stepsSincePreviousResponse(conversation: AgyConversation, step: AgyStep): { toolErrors: number; toolWaitMs: number | null; interrupted: boolean } {
  let toolErrors = 0, interrupted = false;
  const intervals: [number, number][] = [];
  for (let i = conversation.order.indexOf(step) - 1; i >= 0; i--) {
    const s = conversation.order[i]!;
    if (completedResponse(s)) break;
    if (isModelStep(s) && cutOff(s)) interrupted = true;
    if (!s.toolName || isModelStep(s)) continue;
    if (failedTool(s)) toolErrors++;
    const start = s.startedMs ?? s.createdMs;
    if (start !== null && s.completedMs !== null && s.completedMs >= start) intervals.push([start, s.completedMs]);
  }
  return { toolErrors, toolWaitMs: intervals.length ? coveredMs(intervals) : null, interrupted };
}

/** The user-input step that started this step's turn (agy's SYSTEM inputs start none), matching the transcript's turn keys. */
export function turnStart(conversation: AgyConversation, step: AgyStep): number | null {
  for (let i = conversation.order.indexOf(step) - 1; i >= 0; i--) {
    const s = conversation.order[i]!;
    if (s.type === CORTEX_STEP_TYPE.USER_INPUT && s.source !== CORTEX_STEP_SOURCE_SYSTEM) return s.index;
  }
  return null;
}

/**
 * Finished statuses the transcript doesn't record (it writes model steps once, as DONE). CLEARED is excluded: those steps were
 * DONE first and already have a transcript line.
 */
export const CONVERSATION_ONLY_STATUSES: ReadonlySet<number> = new Set([CORTEX_STEP_STATUS.CANCELED, CORTEX_STEP_STATUS.INTERRUPTED, CORTEX_STEP_STATUS.ERROR]);

/** Finished model steps with usage under a status the transcript doesn't record. */
export const conversationOnlySteps = (conversation: AgyConversation): AgyStep[] =>
  conversation.order.filter((s) => isModelStep(s) && s.usage && CONVERSATION_ONLY_STATUSES.has(s.status));
