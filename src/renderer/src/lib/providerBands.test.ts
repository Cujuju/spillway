import { describe, expect, it } from 'vitest';
import type { Credential, LimitWindow } from '@shared/types';
import { bandEmail, bandWindows, depletedUntil, extraLineId, isDepleted, scopeName, shortWindowLabel } from './providerBands';

const HOUR = 3_600_000;
const FIVE_HOURS = 5 * HOUR;
const WEEK = 168 * HOUR;
const RESET_SOON = '2026-01-01T05:00:00.000Z';
const RESET_LATER = '2026-01-03T00:00:00.000Z';

const win = (key: string, durationMs: number | null, over: Partial<LimitWindow> = {}): LimitWindow => ({
  key, label: key, usedPercent: 10, resetsAt: RESET_SOON, status: null, durationMs, scoped: false, resetCadence: null, ...over,
});
const cred = (windows: LimitWindow[]) => ({ windows } as Credential);

describe('bandWindows', () => {
  it('puts the shortest account-wide window first and the longest second', () => {
    const five = win('five_hour', FIVE_HOURS);
    const week = win('seven_day', WEEK);
    const fable = win('fable', WEEK, { scoped: true });
    expect(bandWindows([week, fable, five], FIVE_HOURS)).toEqual({ slots: [five, week], extra: [fable] });
  });

  it('lists middle-length account-wide windows after the scoped ones', () => {
    const day = win('day', 24 * HOUR);
    const fable = win('fable', WEEK, { scoped: true });
    const { slots, extra } = bandWindows([win('week', WEEK), day, win('five', FIVE_HOURS), fable], FIVE_HOURS);
    expect(slots.map((w) => w?.key)).toEqual(['five', 'week']);
    expect(extra).toEqual([fable, day]);
  });

  it('puts a lone window in the column its length matches', () => {
    const five = win('five_hour', FIVE_HOURS);
    const week = win('seven_day', WEEK);
    expect(bandWindows([five], FIVE_HOURS).slots).toEqual([five, null]);
    expect(bandWindows([week], FIVE_HOURS).slots).toEqual([null, week]);
    expect(bandWindows([five], null).slots).toEqual([null, five]);
  });

  it('leaves both columns empty for scoped-only accounts', () => {
    const model = win('ag_gemini', null, { scoped: true });
    expect(bandWindows([model], FIVE_HOURS)).toEqual({ slots: [null, null], extra: [model] });
  });

  it('handles null durationMs and null shortMs with two account-wide windows', () => {
    const timed = win('five_hour', FIVE_HOURS);
    const untimed = win('spend', null);
    expect(bandWindows([untimed, timed], FIVE_HOURS).slots).toEqual([timed, untimed]);
    const week = win('seven_day', WEEK);
    expect(bandWindows([week, timed], null).slots).toEqual([timed, week]);
  });
});

describe('extraLineId', () => {
  it('maps scoped windows to scoped lines and account-wide windows to length lines', () => {
    expect(extraLineId(win('fable', WEEK, { scoped: true }))).toBe('scoped:fable');
    expect(extraLineId(win('day', 24 * HOUR))).toBe(`length:${24 * HOUR}`);
    expect(extraLineId(win('spend', null))).toBeNull();
  });
});

describe('isDepleted / depletedUntil', () => {
  it('needs every account-wide window spent or capped', () => {
    expect(isDepleted(cred([win('five', FIVE_HOURS, { usedPercent: 100 }), win('week', WEEK, { usedPercent: 40 })]))).toBe(false);
    expect(isDepleted(cred([win('five', FIVE_HOURS, { usedPercent: 30 }), win('week', WEEK, { status: 'rejected' })]))).toBe(true);
    expect(isDepleted(cred([win('fable', WEEK, { scoped: true, usedPercent: 100 })]))).toBe(false);
  });

  it('is usable again at the latest reset among spent windows', () => {
    const c = cred([win('five', FIVE_HOURS, { usedPercent: 100 }), win('week', WEEK, { usedPercent: 100, resetsAt: RESET_LATER })]);
    expect(depletedUntil(c)).toBe(Date.parse(RESET_LATER));
    expect(depletedUntil(cred([win('week', WEEK, { usedPercent: 100, resetsAt: null })]))).toBeNull();
  });
});

describe('bandEmail', () => {
  it('hides an email the label already gives', () => {
    expect(bandEmail({ label: 'Work', email: '•••@example.com' })).toBe('•••@example.com');
    expect(bandEmail({ label: 'pm.me', email: '•••@pm.me' })).toBeNull();
    expect(bandEmail({ label: '•••@pm.me', email: '•••@pm.me' })).toBeNull();
    expect(bandEmail({ label: 'Gemini API', email: null })).toBeNull();
  });
});

describe('labels', () => {
  it('names scoped windows by their scope and shortens stacked window labels', () => {
    expect(scopeName('Weekly · Fable')).toBe('Fable');
    expect(scopeName('Claude')).toBe('Claude');
    expect(shortWindowLabel('5-hour')).toBe('5h');
    expect(shortWindowLabel('Weekly')).toBe('Wk');
    expect(shortWindowLabel('Spend limit')).toBe('Spend limit');
  });
});
