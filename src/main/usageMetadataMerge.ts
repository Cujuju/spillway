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

/** A model agy named by enum code only, replaced once its conversation database names it. */
export const resolvesPlaceholder = (old: ActivityEvent, next: ActivityEvent) =>
  old.provider === 'antigravity' && isAntigravityPlaceholderModel(old.model) && !isAntigravityPlaceholderModel(next.model);
