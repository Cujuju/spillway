import { isFableModel, windowAppliesToModel } from '@shared/quotaValue';

export interface SpendEvent { atMs: number; settledAtMs: number; provider: string; model: string; costUsd: number | null }
export type SpendFilter = 'all' | 'non-fable-only' | 'fable-only';
/** One account's spend in `[fromMs, toMs]`. `events` (sorted by start) may reach past the range; never mutated, so indexes keyed by it stay valid. */
export interface AccountSpend { events: readonly SpendEvent[]; fromMs: number; toMs: number }

/** First index whose item is not `before` the target; `list` is sorted so `before` holds for a prefix. */
function firstIndex<T>(list: readonly T[], before: (item: T) => boolean): number {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (before(list[mid]!)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
/** First index with `events[i].atMs > targetMs` (upper bound). */
export const firstAfter = (events: readonly SpendEvent[], targetMs: number): number => firstIndex(events, (e) => e.atMs <= targetMs);
/** First index with `events[i].atMs >= targetMs` (lower bound). */
export const firstAtOrAfter = (events: readonly SpendEvent[], targetMs: number): number => firstIndex(events, (e) => e.atMs < targetMs);

/** Tests each distinct model once: an account's requests repeat a few model names, mostly in runs. */
function memoByModel(test: (model: string) => boolean): (model: string) => boolean {
  const known = new Map<string, boolean>();
  let lastModel: string | undefined, lastResult = false;
  return (model) => {
    if (model === lastModel) return lastResult;
    let result = known.get(model);
    if (result === undefined) { result = test(model); known.set(model, result); }
    lastModel = model; lastResult = result;
    return result;
  };
}

type PricedEvent = SpendEvent & { costUsd: number };
/** A window's events from one account list, and its pending-spend orders per filter. */
interface WindowIndex {
  events: SpendEvent[];
  fable: (model: string) => boolean;
  pending: Map<SpendFilter, { starts: PricedEvent[]; settlements: PricedEvent[] }>;
}
const windowIndexes = new WeakMap<readonly SpendEvent[], Map<string, WindowIndex>>();

/** One quota window's spend: requests on its provider whose model draws from it, limited to `[fromMs, toMs]` by `lo`/`hi`. */
export interface WindowSpend { index: WindowIndex; fromMs: number; toMs: number; lo: number; hi: number }

export function windowSpend(spend: AccountSpend, provider: string, windowKey: string): WindowSpend {
  let byWindow = windowIndexes.get(spend.events);
  if (!byWindow) { byWindow = new Map(); windowIndexes.set(spend.events, byWindow); }
  const key = JSON.stringify([provider, windowKey]);
  let index = byWindow.get(key);
  if (!index) {
    const applies = memoByModel((model) => windowAppliesToModel(provider, windowKey, model));
    // Only Claude splits Fable spend from the rest.
    const fable = memoByModel((model) => provider === 'claude' && isFableModel(model));
    index = { events: spend.events.filter((e) => e.provider === provider && applies(e.model)), fable, pending: new Map() };
    byWindow.set(key, index);
  }
  const { fromMs, toMs } = spend;
  return { index, fromMs, toMs, lo: firstAtOrAfter(index.events, fromMs), hi: firstAfter(index.events, toMs) };
}

/** Sums the window's API spend in `(fromMs, toMs]`, split into Fable and non-Fable. */
export function intervalSpend(win: WindowSpend, fromMs: number, toMs: number): { usd: number; fableUsd: number; nonFableUsd: number; unpriced: boolean } {
  const { events, fable } = win.index;
  let usd = 0, fableUsd = 0, nonFableUsd = 0;
  let unpriced = false;
  for (let i = Math.max(win.lo, firstAfter(events, fromMs)); i < win.hi && events[i]!.atMs <= toMs; i++) {
    const e = events[i]!;
    if (e.costUsd === null) { unpriced = true; continue; }
    usd += e.costUsd;
    if (fable(e.model)) fableUsd += e.costUsd;
    else nonFableUsd += e.costUsd;
  }
  return { usd, fableUsd, nonFableUsd, unpriced };
}

export function matchedSpend(spend: ReturnType<typeof intervalSpend>, filter: SpendFilter): number | null {
  if (spend.unpriced) return null;
  if (filter === 'non-fable-only') return spend.fableUsd > 0 ? null : spend.nonFableUsd;
  if (filter === 'fable-only') return spend.nonFableUsd > 0 ? null : spend.fableUsd;
  return spend.usd;
}

/** Tracks local spend that may still be missing from a reading. Readings arrive in time order. */
export function pendingSpend(win: WindowSpend, filter: SpendFilter) {
  const { index, fromMs, toMs } = win;
  let order = index.pending.get(filter);
  if (!order) {
    const starts = index.events.filter((e): e is PricedEvent => {
      if (e.costUsd === null || e.costUsd <= 0) return false;
      const fable = index.fable(e.model);
      return filter === 'all' || (filter === 'fable-only' ? fable : !fable);
    });
    order = { starts, settlements: [...starts].sort((a, b) => a.settledAtMs - b.settledAtMs) };
    index.pending.set(filter, order);
  }
  const { starts, settlements } = order;
  // A request in range settles after it starts, so none settles before `fromMs`.
  let start = firstAtOrAfter(starts, fromMs), settlement = firstIndex(settlements, (e) => e.settledAtMs < fromMs), pending = 0;
  const startEnd = firstAfter(starts, toMs);
  return (atMs: number) => {
    while (start < startEnd && starts[start]!.atMs <= atMs) pending += starts[start++]!.costUsd;
    while (settlement < settlements.length && settlements[settlement]!.settledAtMs <= atMs) {
      const e = settlements[settlement++]!;
      if (e.atMs >= fromMs && e.atMs <= toMs) pending -= e.costUsd;
    }
    return Math.max(0, pending);
  };
}
