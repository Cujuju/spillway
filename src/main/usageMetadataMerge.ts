import { isDeepStrictEqual } from 'node:util';
import { localHourStart } from '@shared/activityCounts';
import type { ActivityEvent } from '@shared/types';
import { isAntigravityPlaceholderModel } from './clientLogAntigravity';

/** How two records of one request combine their metadata. */
export function mergeHasThinking(a: boolean | null | undefined, b: boolean | null | undefined): boolean | null {
  if (a === true || b === true) return true;
  if (a === false || b === false) return false;
  return null;
}

export function mergeOutcome(first: ActivityEvent | undefined, second: ActivityEvent): ActivityEvent['outcome'] {
  const a = first?.outcome;
  const b = second.outcome;
  if (!a || !b) return a ?? b;
  if (a.source !== 'client-log') return a;
  if (b.source !== 'client-log') return b;
  return {
    source: 'client-log',
    stopReason: a.stopReason ?? b.stopReason,
    toolErrors: a.toolErrors === null || b.toolErrors === null ? a.toolErrors ?? b.toolErrors : Math.max(a.toolErrors, b.toolErrors),
    interrupted: a.interrupted === true || b.interrupted === true ? true : a.interrupted ?? b.interrupted,
    ...(a.toolWaitMs != null || b.toolWaitMs != null ? { toolWaitMs: a.toolWaitMs ?? b.toolWaitMs } : {}),
  };
}

/** What separate content blocks of one Claude response may disagree on. */
const BLOCK_FIELDS = { at: null, outputTokens: null, thinkingTokens: null, hasThinking: null, outcome: null };

/** Two log lines of one Claude response as reconcileUsage would leave them after storing both; null when they are not that. */
export function mergeClaudeBlocks<T extends ActivityEvent>(first: T, second: T): T | null {
  if (first.requestId !== second.requestId || first.source !== 'client-log' || first.provider !== 'claude'
    || localHourStart(Date.parse(first.at)) !== localHourStart(Date.parse(second.at))
    || !isDeepStrictEqual({ ...first, ...BLOCK_FIELDS }, { ...second, ...BLOCK_FIELDS })) return null;
  const final = second.outputTokens > first.outputTokens ? second : { ...first, thinkingTokens: first.thinkingTokens ?? second.thinkingTokens };
  return { ...final, hasThinking: mergeHasThinking(first.hasThinking, second.hasThinking), outcome: mergeOutcome(first, second) };
}

/** A model agy named by enum code only, replaced once its conversation database names it. */
export const resolvesPlaceholder = (old: ActivityEvent, next: ActivityEvent) =>
  old.provider === 'antigravity' && isAntigravityPlaceholderModel(old.model) && !isAntigravityPlaceholderModel(next.model);
