import { describe, expect, it } from 'vitest';
import { layoutLane, type LaneScale } from './quotaLanes';

/** One hour per 10 px from t = 0; text is 4 px per character; times print as the hour. */
const scale = (patch: Partial<LaneScale> = {}): LaneScale => ({
  from: 0, to: 100, now: 50, x: (t) => t * 10, textWidth: (s) => s.length * 4, time: (t) => `${t}h`, ...patch,
});

describe('layoutLane', () => {
  it('cuts a block at each reset and splits it at now', () => {
    const { blocks } = layoutLane({ resets: [40], empty: [] }, scale());
    expect(blocks).toEqual([
      { x: 0, w: 399, projected: false },
      { x: 401, w: 99, projected: false },
      { x: 500, w: 500, projected: true },
    ]);
  });
  it('labels a window with its reset time and its run-out time', () => {
    const { labels, empty } = layoutLane({ resets: [10, 60], empty: [{ from: 45, to: 60 }] }, scale());
    expect(labels).toEqual([
      { x: 445, text: 'Out 45h', anchor: 'end', kind: 'empty' },
      { x: 105, text: '↺ 10h', anchor: 'start', kind: 'reset' },
      { x: 605, text: '↺ 60h', anchor: 'start', kind: 'reset' },
    ]);
    expect(empty).toEqual([{ x: 450, w: 50, projected: false }, { x: 500, w: 100, projected: true }]);
  });
  it('drops a time that does not fit its window', () => {
    const narrow = scale({ textWidth: (s) => s.length * 2 });
    expect(layoutLane({ resets: [10, 14], empty: [{ from: 12, to: 14 }] }, narrow).labels.map((l) => l.text)).toEqual(['↺ 10h', '↺ 14h']);
  });
  it('gives the run-out time its room before the reset time', () => {
    const wide = scale({ textWidth: (s) => s.length * 3 });
    expect(layoutLane({ resets: [10, 15], empty: [{ from: 14, to: 15 }] }, wide).labels.map((l) => l.text)).toEqual(['Out 14h', '↺ 15h']);
  });
  it('draws an open span to the edge of the view', () => {
    expect(layoutLane({ resets: [], empty: [{ from: 80, to: null }] }, scale()).empty).toEqual([{ x: 800, w: 200, projected: true }]);
  });
});
