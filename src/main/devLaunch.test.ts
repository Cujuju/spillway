import { describe, expect, it } from 'vitest';
import { devLaunchTimeline, isDevSplashWindowMessage, isDevStepMessage, parseDevLaunch } from './devLaunch';

const VALID_TOKEN = 'a'.repeat(64);

describe('dev launch contract', () => {
  it('parses only known dev steps with finite timestamps', () => {
    const raw = JSON.stringify({
      start: 1_000,
      done: { proxy: 1_200, mobile: 'bad', app: 1_300, bogus: 5, compile: 2_500 },
    });
    expect(parseDevLaunch(raw)).toEqual({ start: 1_000, done: { proxy: 1_200, compile: 2_500 } });
  });

  it('returns null when missing, malformed, or lacking a finite start', () => {
    expect(parseDevLaunch(undefined)).toBeNull();
    expect(parseDevLaunch('not json')).toBeNull();
    expect(parseDevLaunch(JSON.stringify({ done: {} }))).toBeNull();
  });

  it('validates splash window media source id and loopback handoff endpoint', () => {
    const valid = parseDevLaunch(JSON.stringify({
      start: 1,
      done: {},
      splashWindowId: 'window:1312:0',
      handoff: { url: 'http://127.0.0.1:45678', token: VALID_TOKEN },
    }));
    expect(valid).toEqual({
      start: 1,
      done: {},
      splashWindowId: 'window:1312:0',
      handoff: { url: 'http://127.0.0.1:45678', token: VALID_TOKEN },
    });

    const rejected = parseDevLaunch(JSON.stringify({
      start: 1,
      done: {},
      splashWindowId: 'screen:0:0',
      handoff: { url: 'http://example.com:80', token: VALID_TOKEN },
    }));
    expect(rejected).toEqual({ start: 1, done: {} });

    const badToken = parseDevLaunch(JSON.stringify({
      start: 1,
      done: {},
      handoff: { url: 'http://127.0.0.1:45678', token: 'short' },
    }));
    expect(badToken).toEqual({ start: 1, done: {} });
  });

  it('computes non-negative step offsets from launch start', () => {
    expect(devLaunchTimeline({ start: 1_000, done: { proxy: 900, mobile: 2_500 } })).toEqual({ proxy: 0, mobile: 1_500 });
  });

  it('guards IPC step and splash-window messages', () => {
    expect(isDevStepMessage({ type: 'spillway:dev-step', id: 'vite', at: 5 })).toBe(true);
    expect(isDevStepMessage({ type: 'spillway:dev-step', id: 'app', at: 5 })).toBe(false);
    expect(isDevStepMessage({ type: 'spillway:dev-step', id: 'vite', at: Number.NaN })).toBe(false);
    expect(isDevSplashWindowMessage({ type: 'spillway:dev-splash-window', id: 'window:42:0' })).toBe(true);
    expect(isDevSplashWindowMessage({ type: 'spillway:dev-splash-window', id: 'screen:0:0' })).toBe(false);
  });
});
