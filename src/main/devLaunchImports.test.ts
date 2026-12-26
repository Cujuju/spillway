import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

// The dev launcher runs these unbuilt, so imports need `.ts`; Vitest alone would resolve them without it.
// splashWindow.ts imports electron and can't load here, so its imports are listed instead.
const MODULES = [
  '../shared/app.ts',
  './devLaunch.ts',
  './devLaunchSupervisor.ts',
  './splashSteps.ts',
  './splashTheme.ts',
  './splashTimeline.ts',
];

describe('dev launcher imports', () => {
  it.each(MODULES)('loads %s in plain Node', (file) => {
    const url = new URL(file, import.meta.url).href;
    const script = `await import(${JSON.stringify(url)}); console.log('loaded')`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(out.trim()).toBe('loaded');
  });
});
