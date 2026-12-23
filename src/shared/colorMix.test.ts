import { expect, it } from 'vitest';
import { mixOklch, mixSrgb } from './colorMix';

/** from, to, percent of `to`, then Chromium's canvas pixels for color-mix in oklch and in srgb. */
const CHROMIUM = [
  ['#ef4444', '#f59e0b', 50, '#f87315', '#f27128'],
  ['#f59e0b', '#10b981', 2, '#f29f00', '#f09f0d'],
  ['#f59e0b', '#10b981', 50, '#a4b425', '#83ac46'],
  ['#bf616a', '#ebcb8b', 30, '#d37f68', '#cc8174'],
  // Red hue just below 360°: the mix must cross 0°, not go round through blue.
  ['#f38ba8', '#f9e2af', 76, '#fecd9c', '#f8cdad'],
  ['#dc322f', '#b58900', 24, '#d84c00', '#d34724'],
] as const;

it.each(CHROMIUM)('mixes %s and %s at %i%% as Chromium does', (from, to, percent, oklch, srgb) => {
  expect(mixOklch(from, to, percent / 100)).toBe(oklch);
  expect(mixSrgb(from, to, percent / 100)).toBe(srgb);
});
