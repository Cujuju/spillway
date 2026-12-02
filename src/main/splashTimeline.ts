// Persists the last complete launch's step times per mode in the app's profile. Pure erasable TS.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeSplashTimeline, stepsFor, type SplashMode, type SplashTimeline } from './splashSteps.ts';

const TIMELINE_FILE: Readonly<Record<SplashMode, string>> = {
  app: 'splash-timeline.json',
  dev: 'splash-timeline-dev.json',
};

const timelineFile = (dir: string, mode: SplashMode): string => path.join(dir, TIMELINE_FILE[mode]);

export function readSplashTimeline(dir: string, mode: SplashMode): SplashTimeline | null {
  try {
    return normalizeSplashTimeline(JSON.parse(readFileSync(timelineFile(dir, mode), 'utf8')), stepsFor(mode));
  } catch {
    return null;
  }
}

/** Saves a complete launch in monotonic step order so the next launch can pace its bar. */
export function writeSplashTimeline(dir: string, mode: SplashMode, done: SplashTimeline): void {
  const ordered: SplashTimeline = {};
  let previous = 0;
  for (const { id } of stepsFor(mode)) {
    const at = done[id];
    if (at === undefined) return;
    previous = Math.max(previous, at);
    ordered[id] = previous;
  }
  try {
    const file = timelineFile(dir, mode);
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(ordered), 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    console.error('[splash] could not save timeline (cosmetic; ignoring):', err);
  }
}
