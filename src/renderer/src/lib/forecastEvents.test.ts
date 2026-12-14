import { describe, expect, it } from 'vitest';
import { H, FIVE_H, NOW, win, account, run } from './forecast.fixture';

const hours = (t: number) => (t - NOW) / H;

describe('project: lane events', () => {
  // Half left, 50%/h: empty at 1h, refilled at 2h, empty again at 4h, refilled at 7h (fixed cadence).
  const p = run([account('a', [win('five_hour', 50, 2 * H, FIVE_H, { resetCadence: 'fixed' })])], 'five_hour', 50, 'soonest-reset', 8 / 24);
  it('records every reset that gives quota back', () => {
    expect(p.resets.map(hours)).toEqual([2, 7]);
  });
  it('records each stretch at 0%, from run-out to refill', () => {
    expect(p.empty.map((e) => [hours(e.from), e.to === null ? null : hours(e.to)])).toEqual([[1, 2], [4, 7]]);
  });
  it('opens a span at now when the pool starts empty', () => {
    const q = run([account('a', [win('five_hour', 100, H, FIVE_H)])], 'five_hour', 0, 'soonest-reset', 4 / 24);
    expect(q.empty.map((e) => [hours(e.from), e.to === null ? null : hours(e.to)])).toEqual([[0, 1]]);
  });
  it('skips a reset that restores nothing', () => {
    const q = run([account('a', [win('five_hour', 0, H, FIVE_H, { resetCadence: 'fixed' })])], 'five_hour', 0, 'soonest-reset', 4 / 24);
    expect(q.resets).toEqual([]);
  });
});
