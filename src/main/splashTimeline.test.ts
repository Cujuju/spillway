import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, expect, it } from 'vitest';
import { readSplashTimeline, writeSplashTimeline } from './splashTimeline';

const dir = mkdtempSync(path.join(tmpdir(), 'spillway-splash-timeline-'));
const APP_LAUNCH = { app: 150, storage: 400, services: 900, window: 500, ready: 1_800 };
const DEV_LAUNCH = { proxy: 300, mobile: 1_500, compile: 4_000, vite: 4_800, ...APP_LAUNCH, app: 5_100, storage: 5_400, services: 5_900, window: 6_500, ready: 7_200 };

afterEach(() => {
  for (const name of ['splash-timeline.json', 'splash-timeline-dev.json']) rmSync(path.join(dir, name), { force: true });
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

it('saves a complete launch in monotonic step order', () => {
  writeSplashTimeline(dir, 'app', APP_LAUNCH);
  expect(JSON.parse(readFileSync(path.join(dir, 'splash-timeline.json'), 'utf8'))).toMatchObject({ services: 900, window: 900, ready: 1_800 });
  expect(readSplashTimeline(dir, 'app')).toMatchObject({ app: 150, window: 900, ready: 1_800 });
});

it('ignores incomplete launches', () => {
  writeSplashTimeline(dir, 'app', { app: 150, storage: 400 });
  expect(readSplashTimeline(dir, 'app')).toBeNull();
});

it('keeps dev and app timelines separate', () => {
  writeSplashTimeline(dir, 'dev', DEV_LAUNCH);
  expect(readSplashTimeline(dir, 'app')).toBeNull();
  expect(readSplashTimeline(dir, 'dev')).toMatchObject({ proxy: 300, compile: 4_000, vite: 4_800, ready: 7_200 });
  writeSplashTimeline(dir, 'dev', APP_LAUNCH);
  expect(readSplashTimeline(dir, 'dev')).toMatchObject({ proxy: 300 });
});
