import type { ActivityCounts } from '@shared/types';
import type { IdentityRow } from './usageLedger';

/** Exact integer fields shared by totals and usage identities, used to prove which effort bucket owns a merged proxy row. */
export const RESIDUAL_COUNTS = ['requests', 'failed', 'inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens',
  'latencyCount', 'latencySumMs', 'ttftCount', 'ttftSumMs'] as const;
export type ResidualCounts = Pick<ActivityCounts, (typeof RESIDUAL_COUNTS)[number]>;

export interface DecodeBackfillRow extends IdentityRow {
  identity_rowid: number;
  identity_effort: string | null;
  request_event: string;
}

export interface CandidateBucket { key: string; effort: string | null }

export interface PendingOwner {
  row: Omit<DecodeBackfillRow, 'request_event'>;
  counts: ActivityCounts;
  baseKey: string;
  options: CandidateBucket[];
  pruned: boolean;
}

export interface OwnerType {
  items: PendingOwner[];
  counts: ActivityCounts;
  baseKey: string;
  options: CandidateBucket[];
  /** Number of items whose historical client match suggests options[1] (effort), for 2-option types. */
  hintAlt: number;
  /** Preferred option index for multi-option pruned types. */
  hintOption: number;
}

export interface SearchFrame {
  pick: number;
  skipsLeft: number;
  branches: { counts: number[]; toSkip: number }[];
  /** Lazy cursor for 2-option types; unused when `branches` is populated. */
  maxBase: number;
  maxEffort: number;
  toSkip: number;
  maxSkip: number;
  order: number[];
  orderIdx: number;
  trailMark: number;
}

export const addResidual = (res: ResidualCounts, c: ActivityCounts, factor: number) => {
  if (!factor) return;
  for (const k of RESIDUAL_COUNTS) res[k] += factor * c[k];
};

export function maxCopies(res: ResidualCounts | undefined, c: ActivityCounts, limit: number): number {
  if (!res) return 0;
  let max = limit;
  for (const k of RESIDUAL_COUNTS) {
    if (res[k] < 0) return 0;
    if (c[k] > 0) max = Math.min(max, Math.floor(res[k] / c[k]));
  }
  return max;
}

/** Orders integer choices in `[lo, hi]` outward from `hint` so witness allocations are visited first. */
function hintOrder(lo: number, hi: number, hint: number): number[] {
  const out: number[] = [];
  const clamped = Math.max(lo, Math.min(hi, hint));
  out.push(clamped);
  for (let d = 1; clamped - d >= lo || clamped + d <= hi; d++) {
    if (clamped + d <= hi) out.push(clamped + d);
    if (clamped - d >= lo) out.push(clamped - d);
  }
  return out;
}

export function makeFrame(
  types: readonly OwnerType[],
  used: readonly boolean[],
  residuals: ReadonlyMap<string, ResidualCounts>,
  skipsLeft: number,
  trailMark: number,
  checkWork: () => boolean,
): SearchFrame | null {
  let pick = -1;
  let bestChoices = Infinity;
  let bestBase = 0;
  let bestEffort = 0;
  let bestBranches: { counts: number[]; toSkip: number }[] = [];
  for (let i = 0; i < types.length; i++) {
    if (used[i]) continue;
    if (!checkWork()) return null;
    const type = types[i]!;
    const n = type.items.length;
    if (type.options.length === 2) {
      const maxBase = maxCopies(residuals.get(type.options[0]!.key), type.counts, n);
      const maxEffort = maxCopies(residuals.get(type.options[1]!.key), type.counts, n);
      const maxSkip = Math.min(n, skipsLeft);
      let choices = 0;
      for (let s = 0; s <= maxSkip; s++) {
        const assignable = n - s;
        choices += Math.max(0, Math.min(assignable, maxEffort) - Math.max(0, assignable - maxBase) + 1);
      }
      if (choices < bestChoices) {
        pick = i; bestChoices = choices; bestBase = maxBase; bestEffort = maxEffort; bestBranches = [];
        if (choices === 0) break;
      }
    } else {
      const order = [type.hintOption, ...type.options.map((_, idx) => idx).filter((idx) => idx !== type.hintOption)];
      const branches: { counts: number[]; toSkip: number }[] = [];
      for (const o of order) {
        if (maxCopies(residuals.get(type.options[o]!.key), type.counts, 1) >= 1) {
          const counts = new Array<number>(type.options.length).fill(0);
          counts[o] = 1;
          branches.push({ counts, toSkip: 0 });
        }
      }
      if (skipsLeft > 0) branches.push({ counts: new Array<number>(type.options.length).fill(0), toSkip: 1 });
      if (branches.length < bestChoices) {
        pick = i; bestChoices = branches.length; bestBranches = branches;
        if (!branches.length) break;
      }
    }
  }
  if (pick < 0 || bestChoices === 0) return null;
  const type = types[pick]!;
  if (type.options.length > 2) {
    return { pick, skipsLeft, branches: bestBranches, maxBase: 0, maxEffort: 0, toSkip: 0, maxSkip: 0, order: [], orderIdx: 0, trailMark };
  }
  const n = type.items.length;
  const lo = Math.max(0, n - bestBase);
  const hi = Math.min(n, bestEffort);
  return {
    pick, skipsLeft, branches: [], maxBase: bestBase, maxEffort: bestEffort, toSkip: 0, maxSkip: Math.min(n, skipsLeft),
    order: lo <= hi ? hintOrder(lo, hi, type.hintAlt) : [], orderIdx: 0, trailMark,
  };
}

export function nextBranch(frame: SearchFrame, type: OwnerType): { counts: number[]; toSkip: number } | null {
  if (type.options.length > 2) return frame.orderIdx < frame.branches.length ? frame.branches[frame.orderIdx++]! : null;
  const n = type.items.length;
  while (frame.toSkip <= frame.maxSkip) {
    if (frame.orderIdx < frame.order.length) {
      const toEffort = frame.order[frame.orderIdx++]!;
      return { counts: [n - frame.toSkip - toEffort, toEffort], toSkip: frame.toSkip };
    }
    frame.toSkip++;
    if (frame.toSkip <= frame.maxSkip) {
      const assignable = n - frame.toSkip;
      const lo = Math.max(0, assignable - frame.maxBase);
      const hi = Math.min(assignable, frame.maxEffort);
      frame.order = lo <= hi ? hintOrder(lo, hi, type.hintAlt) : [];
      frame.orderIdx = 0;
    }
  }
  return null;
}
