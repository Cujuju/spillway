import { describe, expect, it } from 'vitest';
import type { LimitWindow } from '@shared/types';
import { bandEmail, bandLines, lineLabel, shortWindowLabel, windowLineId } from './providerBands';

const HOUR = 3_600_000;
const FIVE_HOURS = 5 * HOUR;
const WEEK = 168 * HOUR;
const RESET_SOON = '2026-01-01T05:00:00.000Z';

const win = (key: string, durationMs: number | null, over: Partial<LimitWindow> = {}): LimitWindow => ({
  key, label: key, usedPercent: 10, resetsAt: RESET_SOON, status: null, durationMs, scoped: false, resetCadence: null, ...over,
});

describe('bandLines', () => {
  it('lists account-wide windows shortest first, then scoped windows in reported order', () => {
    const five = win('five_hour', FIVE_HOURS);
    const day = win('day', 24 * HOUR);
    const week = win('seven_day', WEEK);
    const fable = win('fable', WEEK, { scoped: true });
    const gemini = win('ag_gemini', null, { scoped: true });
    expect(bandLines([week, fable, five, gemini, day])).toEqual([five, day, week, fable, gemini]);
  });

  it('puts account-wide windows of unknown length last among them', () => {
    const timed = win('five_hour', FIVE_HOURS);
    const untimed = win('spend', null);
    expect(bandLines([untimed, timed])).toEqual([timed, untimed]);
  });

  it('keeps scoped-only accounts', () => {
    const model = win('ag_gemini', null, { scoped: true });
    expect(bandLines([model])).toEqual([model]);
  });
});

describe('windowLineId', () => {
  it('maps scoped windows to scoped lines and account-wide windows to length lines', () => {
    expect(windowLineId(win('fable', WEEK, { scoped: true }))).toBe('scoped:fable');
    expect(windowLineId(win('day', 24 * HOUR))).toBe(`length:${24 * HOUR}`);
    expect(windowLineId(win('spend', null))).toBeNull();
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
  it('shortens window labels, part by part for scoped ones', () => {
    expect(shortWindowLabel('5-hour')).toBe('5h');
    expect(shortWindowLabel('Weekly')).toBe('Wk');
    expect(shortWindowLabel('Spend limit')).toBe('Spend limit');
    expect(lineLabel('Weekly · Fable')).toBe('Wk · Fable');
    expect(lineLabel('Gemini')).toBe('Gemini');
  });
});
