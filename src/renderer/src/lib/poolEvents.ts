import type { HistorySample } from '@shared/types';
import { resetBetween } from '@shared/usageWindows';
import type { AccountShare } from './poolCapacity';
import type { SeriesPoint } from './poolHistory';

/** When a pool refills and when it sits empty, for the chart's provider lanes (epoch ms). */

/** A stretch with no quota left; `to` is null while it lasts past the known range. */
export interface EmptySpan {
  from: number;
  to: number | null;
}

export interface PoolEvents {
  /** Times a reset gave the pool quota back, ascending. */
  resets: number[];
  /** Stretches at 0% remaining, ascending. */
  empty: EmptySpan[];
}

/**
 * Past resets that gave quota back: an account's recorded reset between two of its readings.
 * An early reset happened by the later reading, so it takes whichever is sooner.
 */
export function pastResets(samples: HistorySample[], shares: Map<string, AccountShare>, key: string, from: number): number[] {
  const out: number[] = [];
  for (const id of shares.keys()) {
    let prev: HistorySample | undefined;
    for (const s of samples) {
      if (s.used[id]?.[key] === undefined) continue;
      if (prev && (prev.used[id]?.[key] ?? 0) > 0 && resetBetween(prev, s, id, key)) {
        const prevReset = prev.resets?.[id]?.[key];
        const at = prevReset !== undefined ? Math.min(prevReset, Date.parse(s.at)) : Date.parse(s.at);
        if (at >= from) out.push(at);
      }
      prev = s;
    }
  }
  return out.sort((a, b) => a - b);
}

/** Stretches where a series sits at 0%; one still empty at its last point stays open. */
export function emptySpans(points: readonly SeriesPoint[]): EmptySpan[] {
  const out: EmptySpan[] = [];
  let open: EmptySpan | null = null;
  for (const p of points) {
    if (p.remaining <= 0 && !open) out.push((open = { from: p.t, to: null }));
    else if (p.remaining > 0 && open) {
      open.to = p.t;
      open = null;
    }
  }
  return out;
}

/** History then projection. A past span still open at `now` continues as the projection's span from `now`, or ends there. */
export function joinEvents(past: PoolEvents, future: PoolEvents, now: number): PoolEvents {
  const empty = past.empty.map((s) => ({ ...s }));
  const ahead = [...future.empty];
  const last = empty.at(-1);
  if (last && last.to === null) {
    if (ahead[0] && ahead[0].from <= now) last.to = ahead.shift()!.to;
    else last.to = now;
  }
  return { resets: [...past.resets, ...future.resets], empty: [...empty, ...ahead] };
}
