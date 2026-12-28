/** Activity → Thinking compares user prompts with or without approved context and grades each new reply. */
import { settingKey, type ThinkingQuery, type ThinkingSetting, type TurnKind } from './thinking';

/** Turns a test samples, as offered in its plan. */
export const TEST_TURN_CHOICES = [10, 20, 40] as const;
export const DEFAULT_TEST_TURNS = 20;
/** Fewer graded turns than this in a kind reads "too few to tell". */
export const MIN_KIND_GRADED = 5;

/** Why a turn has no recorded body to replay. */
export type CaptureGap = 'local-log' | 'capture-off' | 'aged-out' | 'expired' | 'pending' | 'not-recorded';
/** What the user can do about each gap; gaps with nothing to do have no advice. */
export const CAPTURE_GAP_ADVICE: Partial<Record<CaptureGap, string>> = {
  'local-log': 'Only turns sent through the proxy have a recorded request.',
  'capture-off': 'Keep Record bodies on in Settings → Data; turns from then on are recorded.',
  'aged-out': 'Test a more recent range.',
  expired: 'Raise Keep bodies or Body budget in Settings → Data to keep more bodies.',
  pending: 'Capture ingest is still catching up; test again once it has.',
};
/** Advice for a plan's skipped turns, most common cause first, each once. */
export const captureAdvice = (skipped: TestPlan['skipped']): string[] =>
  [...new Set(skipped.flatMap((s) => (s.cause && CAPTURE_GAP_ADVICE[s.cause]) || []))];

export type PromptSource = 'captures' | 'claude-code';

export const TASK_CATEGORIES = ['Coding', 'Debugging', 'Architecture', 'Research', 'Writing', 'Planning', 'Other'] as const;
export type TaskCategory = typeof TASK_CATEGORIES[number];
export type TaskCheck = { category: TaskCategory; status: 'ready' | 'context' | 'tools' } | { status: 'error'; category?: never };
export type Assessment = 'reply' | 'completion' | 'contextual';

export interface ContextMessage { role: 'user' | 'assistant'; text: string }
export interface ContextSample { messages: ContextMessage[]; outcome: string }
export interface ContextSelection { index: number; start: number }
export interface ContextCriteria {
  status: 'ready' | 'tools' | 'context' | 'error';
  category?: TaskCategory;
  criteria: string;
}
// Bound editable checks and reserve the full allowance in each grading estimate.
export const MAX_CRITERIA_CHARS = 4096;
export interface ContextStart { criteria: string[]; save: boolean }
export interface ContextCaseSummary {
  id: string;
  revision: number;
  createdAt: string;
  setting: ThinkingSetting;
  count: number;
}

export interface TestPlanRequest {
  assessment?: Assessment;
  source?: PromptSource;
  query: ThinkingQuery;
  setting: ThinkingSetting;
  /** Additional settings. The baseline also answers every prompt. */
  alternatives: ThinkingSetting[];
  turns: number;
}

/** What a test would do and cost; nothing runs until it is started. Expires like an eval replay preview. */
export interface TestPlan {
  assessment?: Assessment;
  source?: PromptSource;
  /** Masked, transient preview of the exact sample bound to this plan. */
  prompts?: string[];
  contexts?: ContextSample[];
  checks?: ContextCriteria[];
  /** Charges incurred before Start, including excluded rows. Null if usage was missing. */
  preparationCostUsd?: number | null;
  mode: 'prompt';
  id: string;
  setting: ThinkingSetting;
  alternatives: ThinkingSetting[];
  /** Turns sampled per kind, spread evenly across the kinds that have replayable turns. */
  sampled: { kind: TurnKind; turns: number }[];
  /** This setting's turns in range, and how many have a complete recorded request by archive metadata. Sampled bodies are checked; failures move to `skipped`. */
  eligibleTurns: number;
  replayableTurns: number;
  clickhouseTurns: number;
  /** Why the other turns can't be replayed, most common first. `cause` is set when the recorded body is missing. */
  skipped: { reason: string; turns: number; cause?: CaptureGap }[];
  /** Estimated list price of the next approval step. */
  estimatedCostUsd: number;
  expiresAt: string;
}

export type TestState = 'running' | 'complete' | 'failed' | 'canceled';
// Older tests stored next-move agreement.
export type TurnOutcome = 'match' | 'differ' | 'pass' | 'fail' | 'error';

export interface PromptReplies {
  messages?: ContextMessage[];
  /** Common requirements or exclusion reason. Only saved in opt-in cases. */
  criteria?: string;
  prompt: string;
  replies: Record<string, { text: string; reason: string }>;
}

export interface TurnGrade {
  promptIndex?: number;
  costUsd?: number | null;
  /** The sampled turn's first request time and trace, for finding it in Traces. */
  turnAt: string;
  traceId: string | null;
  kind: TurnKind;
  alternative: ThinkingSetting;
  outcome: TurnOutcome;
  /** Generic failure description. New grader explanations stay with the in-memory reply. */
  reason: string;
}

export interface KindResult { kind: TurnKind; matched: number; graded: number }

export interface AlternativeResult {
  /** Generation only. Missing usage makes the total unknown. */
  costUsd?: number | null;
  setting: ThinkingSetting;
  matched: number;
  /** Replies graded pass or fail, or match or differ on older tests. */
  graded: number;
  errors: number;
  byKind: KindResult[];
  /** 0..1 match rate with each kind weighted by its share of this setting's turns; null when nothing was graded. */
  weightedMatchShare: number | null;
}

export interface ThinkingTest {
  contextual?: boolean;
  /** Completion and contextual tests have a check per sampled prompt, keyed by prompt index. */
  tasks?: Record<number, TaskCheck>;
  source?: PromptSource;
  mode?: 'prompt';
  gradingCostUsd?: number | null;
  id: string;
  setting: ThinkingSetting;
  state: TestState;
  startedAt: string;
  finishedAt: string | null;
  /** Setting evaluations finished and planned, including excluded tasks. */
  done: number;
  total: number;
  /** Spent so far on replays and grading. */
  costUsd: number;
  results: AlternativeResult[];
  grades: TurnGrade[];
  error: string | null;
}

/** Compare on the same prompts, including when trace IDs repeat across sources. */
export function baselineComparison(test: ThinkingTest, setting: ThinkingSetting, category?: TaskCategory) {
  const baseline = new Set(test.grades
    .filter(g => g.outcome === 'pass' && g.promptIndex !== undefined && settingKey(g.alternative) === settingKey(test.setting)
      && (!category || test.tasks?.[g.promptIndex]?.category === category))
    .map(g => g.promptIndex));
  const paired = test.grades.filter(g => (g.outcome === 'pass' || g.outcome === 'fail')
    && settingKey(g.alternative) === settingKey(setting) && baseline.has(g.promptIndex));
  const misses = paired.filter(g => g.outcome === 'fail').map(g => g.promptIndex!).sort((a, b) => a - b);
  return { graded: paired.length, passed: paired.length - misses.length, ungraded: baseline.size - paired.length, misses };
}

/** Include failed attempts. A partial run, missing price or ungraded attempt makes the rate unreliable. */
export function costPerPass(test: ThinkingTest, result: AlternativeResult): number | null {
  if (test.state !== 'complete' || result.costUsd == null || !result.matched || result.errors) return null;
  return result.costUsd / result.matched;
}

/** Only compare complete sets of attempts with known generation costs. */
export function savingPerPass(test: ThinkingTest, result: AlternativeResult): number | null {
  const baseline = test.results.find(r => settingKey(r.setting) === settingKey(test.setting));
  if (!baseline || settingKey(result.setting) === settingKey(test.setting) || baseline.graded !== result.graded) return null;
  const base = costPerPass(test, baseline), candidate = costPerPass(test, result);
  return base && candidate != null ? 1 - candidate / base : null;
}
