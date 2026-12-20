import { expect, it } from 'vitest';
import { trendLine } from './trendLine';

it('keeps holes in the time axis and separates runs', () => {
  expect(trendLine([0, 2, null, 1, 0])).toBe('M0 95L25 5M75 50L100 95');
});
it('omits isolated samples and distinguishes constant zero from missing data', () => {
  expect(trendLine([1])).toBe('');
  expect(trendLine([2, null, 0])).toBe('');
  expect(trendLine([0, 0])).toBe('M0 50L100 50');
});
