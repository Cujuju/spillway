import { describe, expect, it } from 'vitest';
import type { HistorySample } from '@shared/types';
import type { AccountShare } from './poolCapacity';
import { emptySpans, joinEvents, pastResets } from './poolEvents';

const H = 3_600_000;
const NOW = Date.parse('2026-10-25T00:00:00Z');
const iso = (t: number) => new Date(t).toISOString();
const sample = (at: number, used: number, resetAt: number): HistorySample => ({ at: iso(at), used: { a: { five_hour: used } }, resets: { a: { five_hour: resetAt } } });
const shares = new Map<string, AccountShare>([['a', { share: 1, cost: {} }]]);

describe('pastResets', () => {
  it('takes the recorded reset time between two readings', () => {
    const samples = [sample(NOW - 3 * H, 40, NOW - 2 * H), sample(NOW - H, 5, NOW + 3 * H)];
    expect(pastResets(samples, shares, 'five_hour', -Infinity)).toEqual([NOW - 2 * H]);
  });
  it('dates an early reset no later than the reading that saw it', () => {
    const samples = [sample(NOW - 3 * H, 40, NOW + H), sample(NOW - 2 * H, 0, NOW + 3 * H)];
    expect(pastResets(samples, shares, 'five_hour', -Infinity)).toEqual([NOW - 2 * H]);
  });
  it('skips a reset of an unused window', () => {
    const samples = [sample(NOW - 3 * H, 0, NOW - 2 * H), sample(NOW - H, 0, NOW + 3 * H)];
    expect(pastResets(samples, shares, 'five_hour', -Infinity)).toEqual([]);
  });
});

describe('emptySpans', () => {
  it('spans from the first reading at 0% to the next above it; one still empty stays open', () => {
    const points = [0, 1, 2, 3, 4].map((h, i) => ({ t: NOW + h * H, remaining: [20, 0, 0, 60, 0][i]! }));
    expect(emptySpans(points)).toEqual([{ from: NOW + H, to: NOW + 3 * H }, { from: NOW + 4 * H, to: null }]);
  });
});

describe('joinEvents', () => {
  it('continues a span open at now into the projected one', () => {
    const past = { resets: [NOW - H], empty: [{ from: NOW - 0.5 * H, to: null }] };
    const future = { resets: [NOW + H], empty: [{ from: NOW, to: NOW + H }] };
    expect(joinEvents(past, future, NOW)).toEqual({ resets: [NOW - H, NOW + H], empty: [{ from: NOW - 0.5 * H, to: NOW + H }] });
  });
  it('ends an open past span at now when the projection is not empty', () => {
    const joined = joinEvents({ resets: [], empty: [{ from: NOW - H, to: null }] }, { resets: [], empty: [] }, NOW);
    expect(joined.empty).toEqual([{ from: NOW - H, to: NOW }]);
  });
});
