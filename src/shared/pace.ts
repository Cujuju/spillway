import type { LimitWindow } from './types';

/** Percentage points either side of even pace still counted as 'on'. */
export const ON_PACE_BAND = 5;
const FULL = 100;

export type PaceState = 'over' | 'on' | 'under';

export interface WindowPace {
  /** Share of the window elapsed, 0–100. */
  elapsedPercent: number;
  /** usedPercent − elapsedPercent, percentage points; positive = using faster than even pace. */
  deltaPercent: number;
  /** 'on' within ON_PACE_BAND points of even pace, else 'over' / 'under'. */
  state: PaceState;
}

/** Text colour per pace. */
export const PACE_TONE = { over: 'amber', on: 'muted', under: 'green' } as const satisfies Record<PaceState, string>;

/** Signed gap to even pace in points, "On" inside the band, and its meaning in words. */
export function paceText(pace: WindowPace): { mark: string; title: string } {
  if (pace.state === 'on') return { mark: 'On', title: 'On pace' };
  const gap = Math.round(Math.abs(pace.deltaPercent));
  return { mark: `${pace.state === 'over' ? '▲' : '▼'}${gap}`, title: `${gap} points ${pace.state} pace` };
}

/** Pace of one window at `now` (epoch ms); null when it cannot be judged. */
export function windowPace(window: Pick<LimitWindow, 'durationMs' | 'resetsAt' | 'usedPercent' | 'status'>, now: number): WindowPace | null {
  const { durationMs, resetsAt, usedPercent, status } = window;
  if (durationMs === null || durationMs <= 0 || resetsAt === null || usedPercent === null
    || status === 'rejected' || usedPercent >= FULL) return null;

  const reset = Date.parse(resetsAt);
  if (Number.isNaN(reset) || now >= reset) return null;

  const start = reset - durationMs;
  const elapsedMs = now - start;
  const elapsedShare = elapsedMs / durationMs;
  if (elapsedMs <= 0) return null;

  const elapsedPercent = Math.min(FULL, Math.max(0, elapsedShare * FULL));
  const deltaPercent = usedPercent - elapsedPercent;
  const state = deltaPercent > ON_PACE_BAND ? 'over' : deltaPercent < -ON_PACE_BAND ? 'under' : 'on';
  return { elapsedPercent, deltaPercent, state };
}
