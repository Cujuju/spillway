import { RESET_GLYPH } from '@shared/resetTime';
import type { PoolEvents } from './poolEvents';

/** Lays out one provider lane under a quota chart: a block per window, red boxes while empty, times where they fit. */

/** Space between a block's edge and its label, and between two labels (px). */
const LABEL_INSET = 5;
/** Gap at each reset, so consecutive windows read as separate blocks (px). */
const RESET_GAP = 2;

export interface LaneBox {
  x: number;
  w: number;
  /** After now: drawn lighter, like the dashed projection. */
  projected: boolean;
}

export interface LaneLabel {
  x: number;
  text: string;
  /** `start` hangs right of `x` (reset times); `end` ends at `x` (run-out times). */
  anchor: 'start' | 'end';
  kind: 'reset' | 'empty';
}

export interface LaneLayout {
  blocks: LaneBox[];
  empty: LaneBox[];
  labels: LaneLabel[];
}

export interface LaneScale {
  from: number;
  to: number;
  now: number;
  x: (t: number) => number;
  textWidth: (text: string) => number;
  time: (t: number) => string;
}

/** Splits [a, b] at now into recorded and projected boxes, trimming `trimA`/`trimB` px off the outer edges. */
function boxes(a: number, b: number, s: LaneScale, trimA = 0, trimB = 0): LaneBox[] {
  const out: LaneBox[] = [];
  const add = (from: number, to: number, projected: boolean, left: number, right: number) => {
    const x = s.x(from) + left;
    const w = s.x(to) - right - x;
    if (w > 0) out.push({ x, w, projected });
  };
  if (a < s.now) add(a, Math.min(b, s.now), false, trimA, b <= s.now ? trimB : 0);
  if (b > s.now) add(Math.max(a, s.now), b, true, a >= s.now ? trimA : 0, trimB);
  return out;
}

export function layoutLane(events: PoolEvents, s: LaneScale): LaneLayout {
  const resets = events.resets.filter((t) => t > s.from && t < s.to);
  const cuts = [s.from, ...resets, s.to];
  const blocks: LaneBox[] = [];
  const labels: LaneLabel[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const a = cuts[i]!;
    const b = cuts[i + 1]!;
    if (b <= a) continue;
    const opensOnReset = i > 0;
    const closesOnReset = i + 1 < cuts.length - 1;
    blocks.push(...boxes(a, b, s, opensOnReset ? RESET_GAP / 2 : 0, closesOnReset ? RESET_GAP / 2 : 0));
    // The run-out time takes its room first; the reset time fits in what is left.
    let limit = s.x(b) - LABEL_INSET;
    const run = events.empty.find((e) => e.from > a && e.from < b);
    if (run) {
      const end = s.x(run.from) - LABEL_INSET;
      limit = end;
      const text = `Out ${s.time(run.from)}`;
      const w = s.textWidth(text);
      if (end - w >= s.x(a) + LABEL_INSET) {
        labels.push({ x: end, text, anchor: 'end', kind: 'empty' });
        limit = end - w - LABEL_INSET;
      }
    }
    if (opensOnReset) {
      const text = `${RESET_GLYPH} ${s.time(a)}`;
      const x = s.x(a) + LABEL_INSET;
      if (x + s.textWidth(text) <= limit) labels.push({ x, text, anchor: 'start', kind: 'reset' });
    }
  }
  const empty = events.empty
    .map((e) => ({ from: Math.max(e.from, s.from), to: Math.min(e.to ?? s.to, s.to) }))
    .filter((e) => e.to > e.from)
    .flatMap((e) => boxes(e.from, e.to, s));
  return { blocks, empty, labels };
}
