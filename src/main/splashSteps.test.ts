import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { DEV_LAUNCH_STEPS, SPLASH_STEPS, normalizeSplashTimeline, stepsFor } from './splashSteps';

type State = { base: number; at: number; status: string; meta: string; total: string; overdue: boolean; done: boolean };
type Step = { id: string; label: string; lastEndMs: number | null };

const sandbox: { spillwaySplashProgress?: { splashState(steps: Step[], done: Record<string, number>, elapsedMs: number): State } } = {};
vm.runInNewContext(readFileSync(path.join(import.meta.dirname, '../../resources/splash/splash-progress.js'), 'utf8'), sandbox);
const { splashState } = sandbox.spillwaySplashProgress!;

const DURATIONS = [400, 3_600, 500, 1_500, 1_000];
const ends = DURATIONS.reduce<number[]>((acc, ms) => [...acc, (acc.at(-1) ?? 0) + ms], []);
const TOTAL = ends.at(-1)!;
const timed: Step[] = SPLASH_STEPS.map((s, i) => ({ id: s.id, label: s.label, lastEndMs: ends[i]! }));
const untimed: Step[] = SPLASH_STEPS.map((s) => ({ id: s.id, label: s.label, lastEndMs: null }));
const APP_DONE = { app: 400 };

describe('splashState', () => {
  it('glides through a long step at last launch pace, stopping at 90%', () => {
    const s = splashState(timed, APP_DONE, 2_400);
    expect(s.status).toBe('Opening storage');
    expect(s.base).toBeCloseTo(400 / TOTAL);
    expect(s.at).toBeCloseTo((400 + 0.9 * 2_000) / TOTAL);
    expect(s.meta).toBe('2.0 s · last launch 3.6 s');
    expect(s.total).toBe('Total 2.4 s · last launch 7.0 s');
    expect(s.overdue).toBe(false);
  });

  it('caps glide at 90% and marks overdue when slower than last launch', () => {
    const s = splashState(timed, APP_DONE, 6_400);
    expect(s.at).toBeCloseTo((400 + 0.9 * 3_600) / TOTAL);
    expect(s).toMatchObject({ overdue: true, meta: '6.0 s · slower than last launch (3.6 s)', total: 'Total 6.4 s · last launch 7.0 s' });
  });

  it('does not flag a short step overdue before the readability threshold', () => {
    const done = { app: 400, storage: 4_000 };
    expect(splashState(timed, done, 4_000 + 1_000)).toMatchObject({ status: 'Starting services', overdue: false, meta: '' });
  });

  it('uses even steps with no glide on a first launch', () => {
    const s = splashState(untimed, APP_DONE, 2_400);
    expect(s).toMatchObject({ status: 'Opening storage', meta: '2.0 s', total: 'Total 2.4 s', overdue: false });
    expect(s.at).toBeCloseTo(1 / SPLASH_STEPS.length);
    expect(s.at).toBe(s.base);
  });

  it('waits for earlier steps when a later step finishes early', () => {
    const s = splashState(timed, { app: 400, window: 1_500 }, 2_000);
    expect(s.status).toBe('Opening storage');
  });

  it('reports Ready once every step finishes', () => {
    const done = Object.fromEntries(SPLASH_STEPS.map((s, i) => [s.id, ends[i]!]));
    expect(splashState(timed, done, TOTAL)).toMatchObject({ at: 1, status: 'Ready', done: true });
  });

  it('falls back to untimed mode for an out-of-order timeline', () => {
    const broken = timed.map((s, i) => (i === 2 ? { ...s, lastEndMs: 1 } : s));
    expect(splashState(broken, APP_DONE, 2_400).meta).toBe('2.0 s');
  });
});

describe('splash steps', () => {
  it('prepends dev launch steps only in dev mode', () => {
    expect(stepsFor('dev').map((s) => s.id)).toEqual([...DEV_LAUNCH_STEPS, ...SPLASH_STEPS].map((s) => s.id));
    expect(stepsFor('app')).toBe(SPLASH_STEPS);
  });

  it('keeps only complete monotonic timelines', () => {
    const full = Object.fromEntries(SPLASH_STEPS.map((s, i) => [s.id, ends[i]!]));
    expect(normalizeSplashTimeline(full, SPLASH_STEPS)).toEqual(full);
    expect(normalizeSplashTimeline({ ...full, ready: undefined }, SPLASH_STEPS)).toBeNull();
    expect(normalizeSplashTimeline({ ...full, window: 1 }, SPLASH_STEPS)).toBeNull();
    expect(normalizeSplashTimeline('invalid', SPLASH_STEPS)).toBeNull();
  });
});
