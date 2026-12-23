import { describe, expect, it } from 'vitest';
import type { LimitWindow } from '@shared/types';
import { bandEmail, bandLines, bandSlots, lineLabel, shortWindowLabel, windowLineId, type PoolLineRef } from './providerBands';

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

describe('bandSlots', () => {
  const lengthLine = (ms: number): PoolLineRef => ({ id: `length:${ms}`, scoped: false, lengthMs: ms });
  const scopedLine = (key: string): PoolLineRef => ({ id: `scoped:${key}`, scoped: true, lengthMs: null });
  const five = win('five_hour', FIVE_HOURS);
  const week = win('seven_day', WEEK);
  const fable = win('fable', WEEK, { scoped: true });
  const gemini = win('ag_gemini', null, { scoped: true });
  const spend = win('spend', null);
  const pool = [lengthLine(FIVE_HOURS), lengthLine(WEEK), scopedLine('fable'), scopedLine('ag_gemini')];
  /** Accounts of one provider with differing windows: whichever sorts first carries the pool column. */
  const accounts = [[five, week, fable, gemini], [five], [week, spend], [gemini], [fable, five], []];
  const ids = (slots: ReturnType<typeof bandSlots>) => slots.map((s) => s.pool?.id ?? null);

  it('lists every pool line exactly once, whatever the account', () => {
    for (const windows of accounts) {
      expect(ids(bandSlots(windows, pool)).filter((id) => id !== null).sort()).toEqual(pool.map((p) => p.id).sort());
    }
  });

  it('keeps every window once, each pool line beside the window it describes', () => {
    for (const windows of accounts) {
      const slots = bandSlots(windows, pool);
      expect(slots.flatMap((s) => (s.window ? [s.window] : []))).toEqual(bandLines(windows));
      for (const s of slots) if (s.window && s.pool) expect(s.pool.id).toBe(windowLineId(s.window));
    }
  });

  it('puts a missing length line in length order and a missing scoped line after the account\'s own', () => {
    expect(ids(bandSlots([week, gemini], pool))).toEqual(['length:' + FIVE_HOURS, 'length:' + WEEK, 'scoped:ag_gemini', 'scoped:fable']);
    expect(bandSlots([week, gemini], pool).map((s) => s.window)).toEqual([null, week, gemini, null]);
  });

  it('keeps a window no pool line describes, with no figure', () => {
    expect(bandSlots([spend, five], pool).find((s) => s.window === spend)).toEqual({ window: spend, pool: null });
  });

  it('gives an account its own lines alone without pool lines', () => {
    expect(bandSlots([week, fable, five], [])).toEqual(bandLines([week, fable, five]).map((w) => ({ window: w, pool: null })));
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
