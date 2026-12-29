import { describe, expect, it } from 'vitest';
import type { Credential, HistorySample, LimitWindow, UsageSnapshot } from './types';
import { consumedBetween, earlyResetFor, earlyResetFromWatermark, exhaustedBlocker, resetBetween, rollPastResets } from './usageWindows';

const NOW = Date.parse('2026-10-25T12:00:00Z');
const win = (resetsAt: string | null, status: LimitWindow['status'] = 'rejected'): LimitWindow => ({
  key: 'five_hour', label: '5-hour', usedPercent: 100, resetsAt, status, durationMs: 5 * 3_600_000, scoped: false, resetCadence: null,
});
const snap = (...windows: LimitWindow[]): UsageSnapshot => ({
  fetchedAt: '', strategy: 'soonest-reset', credentials: [{ id: 'a', windows } as Credential],
});

describe('rollPastResets', () => {
  it('zeroes a window whose reset passed and clears its reset and rejection', () => {
    const rolled = rollPastResets(snap(win('2026-10-25T11:00:00Z')), NOW).credentials[0]!.windows[0]!;
    expect(rolled).toMatchObject({ usedPercent: 0, resetsAt: null, status: 'allowed' });
  });
  it('moves a fixed-cadence window to its next period', () => {
    const fixed = { ...win('2026-10-25T01:00:00Z'), resetCadence: 'fixed' as const };
    expect(rollPastResets(snap(fixed), NOW).credentials[0]!.windows[0]!.resetsAt).toBe('2026-10-25T16:00:00.000Z');
  });
  it('returns the same snapshot when nothing reset', () => {
    const s = snap(win('2026-10-25T13:00:00Z'), win(null));
    expect(rollPastResets(s, NOW)).toBe(s);
  });
});

describe('resetBetween', () => {
  const before = { at: '2026-10-25T11:55:00Z', used: {}, resets: { a: { k: NOW - 1_000 } } };
  it.each([NOW - 3_000, NOW + 1_000])('ignores the same reset reported with jitter (%s)', (reset) => {
    expect(resetBetween(before, { at: '2026-10-25T12:00:00Z', used: {}, resets: { a: { k: reset } } }, 'a', 'k')).toBe(false);
  });
  it('recognizes a passed reset when the next sample has no reset or a later window', () => {
    const after = { at: '2026-10-25T12:00:00Z', used: {} };
    expect(resetBetween(before, after, 'a', 'k')).toBe(true);
    expect(resetBetween(before, { ...after, resets: { a: { k: NOW + 5 * 3_600_000 } } }, 'a', 'k')).toBe(true);
  });
  it('recognizes an earlier reset after a reset credit restarts the window', () => {
    const credited = { ...before, resets: { a: { k: NOW + 8 * 3_600_000 } } };
    expect(resetBetween(credited, { at: '2026-10-25T12:00:00Z', used: {}, resets: { a: { k: NOW + 5 * 3_600_000 } } }, 'a', 'k')).toBe(true);
  });
  it('recognizes an advanced reset before the previous jittered reset has elapsed', () => {
    const lateReset = { ...before, resets: { a: { k: NOW + 1_000 } } };
    const after = { at: '2026-10-25T12:00:00Z', used: {}, resets: { a: { k: NOW + 7 * 24 * 3_600_000 } } };
    expect(resetBetween(lateReset, after, 'a', 'k')).toBe(true);
  });
});

describe('consumedBetween', () => {
  const at = (iso: string, used: number, reset?: number) => ({ at: iso, used: { a: { k: used } }, resets: reset === undefined ? undefined : { a: { k: reset } } });
  it('counts the later value in full after a recorded reset', () => {
    expect(consumedBetween(at('2026-10-25T10:00:00Z', 90, NOW - 1), at('2026-10-25T12:00:00Z', 3), 'a', 'k')).toBe(3);
  });
  it('counts the later value in full after a reset credit moves the reset earlier', () => {
    expect(consumedBetween(at('2026-10-25T11:55:00Z', 3, NOW + 8 * 3_600_000), at('2026-10-25T12:00:00Z', 2, NOW + 5 * 3_600_000), 'a', 'k')).toBe(2);
  });
  it('counts only the increase when reset readings straddle the boundary', () => {
    expect(consumedBetween(at('2026-10-25T11:55:00Z', 90, NOW - 1_000), at('2026-10-25T12:00:00Z', 92, NOW + 1_000), 'a', 'k')).toBe(2);
  });
  it('counts increases and ignores unexplained drops', () => {
    expect(consumedBetween(at('2026-10-25T10:00:00Z', 10), at('2026-10-25T12:00:00Z', 14), 'a', 'k')).toBe(4);
    expect(consumedBetween(at('2026-10-25T10:00:00Z', 10, NOW + 1), at('2026-10-25T12:00:00Z', 9), 'a', 'k')).toBe(0);
  });
  it('is null when either sample lacks the window', () => {
    expect(consumedBetween({ at: '2026-10-25T10:00:00Z', used: {} }, at('2026-10-25T12:00:00Z', 1), 'a', 'k')).toBeNull();
  });
});

describe('exhaustedBlocker', () => {
  const H5 = 5 * 3_600_000;
  const D7 = 7 * 24 * 3_600_000;
  const mk = (key: string, label: string, durationMs: number, usedPercent: number, scoped = false): LimitWindow => ({
    key, label, usedPercent, resetsAt: null, status: usedPercent >= 100 ? 'rejected' : 'allowed', durationMs, scoped, resetCadence: null,
  });

  it('returns an exhausted longer account-wide window capping a shorter one', () => {
    const five = mk('five_hour', '5-hour', H5, 0);
    const week = mk('seven_day', 'Weekly', D7, 100);
    expect(exhaustedBlocker(five, [five, week])).toBe(week);
    expect(exhaustedBlocker(week, [five, week])).toBeNull();
  });

  it('returns null when the longer window is not exhausted', () => {
    const five = mk('five_hour', '5-hour', H5, 0);
    const week = mk('seven_day', 'Weekly', D7, 85);
    expect(exhaustedBlocker(five, [five, week])).toBeNull();
  });

  it('pairs scoped windows only within the same scope prefix', () => {
    const g5 = mk('ag_summary:gemini-5h', '5-hour', H5, 0, false);
    const gw = mk('ag_summary:gemini-weekly', 'Weekly', D7, 20, false);
    const p5 = mk('ag_summary:3p-5h', 'Claude & GPT · 5-hour', H5, 0, true);
    const pw = mk('ag_summary:3p-weekly', 'Claude & GPT · Weekly', D7, 100, true);
    const all = [g5, gw, p5, pw];
    expect(exhaustedBlocker(p5, all, 'antigravity')).toBe(pw);
    expect(exhaustedBlocker(g5, all, 'antigravity')).toBeNull();
  });

  it('caps model-scoped sub-windows when an account-wide weekly window is exhausted', () => {
    const five = mk('five_hour', '5-hour', H5, 10, false);
    const week = mk('seven_day', 'Weekly', D7, 100, false);
    const fable = mk('seven_day_fable', 'Weekly · Fable', D7, 22, true);
    const overage = mk('overage', 'Overage', D7, 15, true);
    const all = [five, week, fable, overage];
    expect(exhaustedBlocker(fable, all, 'claude')).toBe(week);
    expect(exhaustedBlocker(overage, all, 'claude')).toBeNull();
  });

  it('does not cap a scoped weekly window when only the 5-hour window is exhausted', () => {
    const five = mk('five_hour', '5-hour', H5, 100, false);
    const week = mk('seven_day', 'Weekly', D7, 40, false);
    const fable = mk('seven_day_fable', 'Weekly · Fable', D7, 22, true);
    expect(exhaustedBlocker(fable, [five, week, fable], 'claude')).toBeNull();
  });

  it('does not let an exhausted Antigravity or Gemini weekly cap independent scoped pools', () => {
    const gw = mk('ag_summary:gemini-weekly', 'Weekly', D7, 100, false);
    const pw = mk('ag_summary:3p-weekly', 'Claude & GPT · Weekly', D7, 20, true);
    const p5 = mk('ag_summary:3p-5h', 'Claude & GPT · 5-hour', H5, 10, true);
    expect(exhaustedBlocker(pw, [gw, pw, p5], 'antigravity')).toBeNull();
    expect(exhaustedBlocker(p5, [gw, pw, p5], 'antigravity')).toBeNull();
    const gemScoped = mk('gemini_pro_weekly', 'Pro · Weekly', D7, 20, true);
    expect(exhaustedBlocker(gemScoped, [mk('weekly', 'Weekly', D7, 100, false), gemScoped], 'gemini')).toBeNull();
  });
});

describe('earlyResetFor', () => {
  const sample = (iso: string, resetIso: string) => ({
    at: iso,
    used: { a: { w: 10 } },
    resets: { a: { w: Date.parse(resetIso) } },
  });

  it('detects a reset that jumped to a new window well before the prior reset', () => {
    const history = [
      sample('2026-11-23T22:00:27Z', '2026-11-29T08:30:14Z'),
      sample('2026-11-23T22:05:27Z', '2026-11-30T20:03:03Z'),
    ];
    const er = earlyResetFor(history, 'a', 'w', '2026-11-30T20:03:03Z', last(history), last(history));
    expect(er).not.toBeNull();
    expect(er!.previousResetAt).toBe(Date.parse('2026-11-29T08:30:14Z'));
    expect(er!.newResetAt).toBe(Date.parse('2026-11-30T20:03:03Z'));
    expect(er!.aheadByMs).toBeGreaterThan(5 * 24 * 3_600_000);
  });

  it('returns null after the window rolls over to a later reset, even from a snapshot fetched days earlier', () => {
    const history = [
      sample('2026-11-23T22:00:27Z', '2026-11-29T08:30:14Z'),
      sample('2026-11-23T22:05:27Z', '2026-11-30T20:03:03Z'),
    ];
    expect(earlyResetFor(history, 'a', 'w', '2026-12-07T20:03:03Z', last(history), Date.parse('2026-11-30T20:05:00Z'))).toBeNull();
  });

  it('ignores normal resets occurring after the prior reset passed', () => {
    const history = [
      sample('2026-11-23T18:40:00Z', '2026-11-23T18:41:16Z'),
      sample('2026-11-23T19:02:24Z', '2026-11-23T23:41:16Z'),
    ];
    expect(earlyResetFor(history, 'a', 'w', '2026-11-23T23:41:16Z', last(history), last(history))).toBeNull();
  });

  const at = (iso: string, resetIso: string, used: number) => ({ ...sample(iso, resetIso), used: { a: { w: used } } });
  /** The live reading taken with the newest stored sample. */
  const last = (history: { at: string }[]) => Date.parse(history.at(-1)!.at);

  it('does not count idle drift of the provisional reset as a reset', () => {
    // Recorded Codex weekly: reset at 20:50, 18 min before its 21:08 schedule, then idle with reset = reading + 7 days.
    const history = [
      at('2026-11-24T20:50:00Z', '2026-11-24T21:08:05Z', 100),
      at('2026-11-24T20:55:00Z', '2026-12-01T20:50:10Z', 0),
      at('2026-11-24T21:10:00Z', '2026-12-01T21:05:13Z', 0),
      at('2026-11-24T21:25:00Z', '2026-12-01T21:20:49Z', 0),
    ];
    const er = earlyResetFor(history, 'a', 'w', '2026-12-01T21:20:49Z', last(history), last(history));
    expect(er?.previousResetAt).toBe(Date.parse('2026-11-24T21:08:05Z'));
    expect(er?.newResetAt).toBe(Date.parse('2026-12-01T20:50:10Z'));
  });

  it('keeps an early reset after the idle window anchors on first use', () => {
    // Recorded Antigravity Gemini weekly: reset ~2 days early, idle overnight, then anchored at first use.
    const history = [
      at('2026-11-30T22:18:00Z', '2026-12-02T23:01:00Z', 100),
      at('2026-11-30T22:23:00Z', '2026-12-07T22:18:00Z', 0),
      at('2026-11-30T22:28:00Z', '2026-12-07T22:23:00Z', 0),
      at('2026-12-01T09:42:00Z', '2026-12-08T09:37:00Z', 0),
      at('2026-12-01T09:47:00Z', '2026-12-08T09:41:00Z', 0.04),
      at('2026-12-01T09:52:00Z', '2026-12-08T09:41:00Z', 0.17),
    ];
    const er = earlyResetFor(history, 'a', 'w', '2026-12-08T09:41:00Z', last(history), last(history));
    expect(er?.detectedAt).toBe(Date.parse('2026-11-30T22:23:00Z'));
    expect(er?.previousResetAt).toBe(Date.parse('2026-12-02T23:01:00Z'));
  });

  it('returns null when an idle window rolled over on schedule after an earlier early reset', () => {
    const history = [
      at('2026-11-20T10:00:00Z', '2026-11-22T10:00:00Z', 100),
      at('2026-11-20T10:05:00Z', '2026-11-27T10:00:00Z', 0),
      at('2026-11-27T10:05:00Z', '2026-12-04T10:00:00Z', 0),
      at('2026-11-27T10:10:00Z', '2026-12-04T10:05:00Z', 5),
    ];
    expect(earlyResetFor(history, 'a', 'w', '2026-12-04T10:05:00Z', last(history), last(history))).toBeNull();
  });

  const gemini = () => [
    at('2026-11-30T22:18:00Z', '2026-12-02T23:01:00Z', 100),
    at('2026-11-30T22:23:00Z', '2026-12-07T22:18:00Z', 0),
    at('2026-11-30T22:28:00Z', '2026-12-07T22:23:00Z', 0),
  ];

  it('keeps an early reset when the live idle reading is newer than the stored history', () => {
    const er = earlyResetFor(gemini(), 'a', 'w', '2026-12-07T22:25:00Z', Date.parse('2026-11-30T22:30:00Z'), Date.parse('2026-11-30T22:31:00Z'));
    expect(er?.detectedAt).toBe(Date.parse('2026-11-30T22:23:00Z'));
  });

  it('times a live reading by its fetch, so it reads the same every minute and once stored', () => {
    const fetched = Date.parse('2026-11-30T22:23:00Z');
    const before = gemini().slice(0, 1);
    const live = (minutes: number) => earlyResetFor(before, 'a', 'w', '2026-12-07T22:18:00Z', fetched, fetched + minutes * 60_000, 0);
    const stored = earlyResetFor(gemini().slice(0, 2), 'a', 'w', '2026-12-07T22:18:00Z', fetched, fetched + 5 * 60_000, 0);
    expect(live(0)).not.toBeNull();
    expect(live(4)).toEqual(live(0));
    expect(stored).toEqual(live(0));
  });

  it('returns null once the window has no reset pending', () => {
    expect(earlyResetFor(gemini(), 'a', 'w', null, Date.parse('2026-12-09T00:00:00Z'), Date.parse('2026-12-09T00:00:00Z'))).toBeNull();
  });

  it('follows reading shifts within tolerance that add up past it', () => {
    const history = [
      at('2026-11-20T10:00:00Z', '2026-11-22T10:00:00Z', 100),
      at('2026-11-20T10:05:00Z', '2026-11-27T10:00:00Z', 5),
      at('2026-11-20T10:10:00Z', '2026-11-27T10:00:50Z', 5),
      at('2026-11-20T10:15:00Z', '2026-11-27T10:01:40Z', 5),
    ];
    expect(earlyResetFor(history, 'a', 'w', '2026-11-27T10:01:40Z', last(history), last(history))?.previousResetAt).toBe(Date.parse('2026-11-22T10:00:00Z'));
  });

  it('detects in-place early resets when used drops to 0 or >=5% without changing resetsAt', () => {
    // Recorded Dec 28 Antigravity Gemini weekly: 85.26% -> 0% with unchanged 2027-01-02T22:43:55Z reset.
    const geminiWeekly = [
      at('2026-12-28T21:16:30Z', '2027-01-02T22:43:55Z', 85.26),
      at('2026-12-28T21:20:30Z', '2027-01-02T22:43:55Z', 0),
    ];
    const erWeekly = earlyResetFor(geminiWeekly, 'a', 'w', '2027-01-02T22:43:55Z', last(geminiWeekly), last(geminiWeekly), 0);
    expect(erWeekly).toMatchObject({
      detectedAt: Date.parse('2026-12-28T21:20:30Z'),
      previousResetAt: Date.parse('2027-01-02T22:43:55Z'),
      newResetAt: Date.parse('2027-01-02T22:43:55Z'),
      inPlace: true,
    });

    // Recorded Dec 25 Antigravity Gemini 5h: 6.00% -> 0.22% with unchanged reset.
    const gemini5h = [
      at('2026-12-25T00:00:43Z', '2026-12-25T02:30:53Z', 6.0),
      at('2026-12-25T00:05:43Z', '2026-12-25T02:30:53Z', 0.22),
    ];
    expect(earlyResetFor(gemini5h, 'a', 'w', '2026-12-25T02:30:53Z', last(gemini5h), last(gemini5h), 0.22)?.inPlace).toBe(true);

    // Claude 98% remaining -> 100% remaining (2% -> 0% used) in-place reset.
    const claudeSmall = [
      at('2026-12-28T10:00:00Z', '2027-01-02T10:00:00Z', 2),
      at('2026-12-28T10:05:00Z', '2027-01-02T10:00:00Z', 0),
    ];
    expect(earlyResetFor(claudeSmall, 'a', 'w', '2027-01-02T10:00:00Z', last(claudeSmall), last(claudeSmall), 0)?.inPlace).toBe(true);
  });

  it('ignores reservation refunds, 1% rounding bounces, and >100% clamping on unchanged resetsAt', () => {
    const cases: [number, number][] = [
      [56.39, 54.44], // Antigravity 1.94% reservation refund
      [1.0, 0.02],    // Antigravity 0.98% reservation refund settling to real cost
      [1, 0],         // Claude 1% -> 0% integer rounding wobble
      [68, 67],       // Claude 1% wobble
      [102, 100],     // Claude over-limit clamping
    ];
    for (const [prevUsed, nextUsed] of cases) {
      const history = [
        at('2026-12-28T10:00:00Z', '2027-01-02T10:00:00Z', prevUsed),
        at('2026-12-28T10:05:00Z', '2027-01-02T10:00:00Z', nextUsed),
      ];
      expect(earlyResetFor(history, 'a', 'w', '2027-01-02T10:00:00Z', last(history), last(history), nextUsed)).toBeNull();
    }
  });

  it('detects an early reset when an active on_use window clears resetsAt to null', () => {
    const history = [
      at('2026-12-28T10:00:00Z', '2026-12-28T13:00:00Z', 40),
      { at: '2026-12-28T10:05:00Z', used: { a: { w: 0 } }, resets: {} },
    ];
    const er = earlyResetFor(history, 'a', 'w', null, last(history), last(history), 0);
    expect(er).toMatchObject({
      detectedAt: Date.parse('2026-12-28T10:05:00Z'),
      previousResetAt: Date.parse('2026-12-28T13:00:00Z'),
      inPlace: true,
    });
    // Expires once the original reset time passes even if the window stays idle.
    expect(earlyResetFor(history, 'a', 'w', null, last(history), Date.parse('2026-12-28T13:05:00Z'), 0)).toBeNull();
  });

  it('clears an earlier in-place early reset once the window rolls over on schedule', () => {
    const history = [
      at('2026-12-24T23:19:00Z', '2026-12-26T22:43:55Z', 89.3),
      at('2026-12-24T23:24:00Z', '2026-12-26T22:43:55Z', 0),
      at('2026-12-26T22:43:30Z', '2026-12-26T22:43:55Z', 50),
      at('2026-12-26T22:45:30Z', '2027-01-02T22:43:55Z', 0),
    ];
    expect(earlyResetFor(history, 'a', 'w', '2027-01-02T22:43:55Z', last(history), last(history), 0)).toBeNull();
  });

  it('bridges a transient missing-reset sample without losing an early reset', () => {
    const history: HistorySample[] = [
      at('2026-12-28T21:16:30Z', '2027-01-02T22:43:55Z', 85),
      { at: '2026-12-28T21:18:30Z', used: {}, resets: {} }, // transient lookup hiccup
      at('2026-12-28T21:20:30Z', '2027-01-02T22:43:55Z', 0),
    ];
    expect(earlyResetFor(history, 'a', 'w', '2027-01-02T22:43:55Z', last(history), last(history), 0)).toMatchObject({
      detectedAt: Date.parse('2026-12-28T21:20:30Z'),
      previousUsedPercent: 85,
      newUsedPercent: 0,
      inPlace: true,
    });
  });

  it('ignores stale out-of-order observedAt readings and mid-window plan upgrades', () => {
    const staleHistory: HistorySample[] = [
      { ...at('2026-12-28T10:00:00Z', '2027-01-02T10:00:00Z', 50), observed: { a: { w: Date.parse('2026-12-28T10:00:00Z') } } },
      { ...at('2026-12-28T10:02:00Z', '2027-01-02T10:00:00Z', 40), observed: { a: { w: Date.parse('2026-12-28T09:50:00Z') } } },
    ];
    expect(earlyResetFor(staleHistory, 'a', 'w', '2027-01-02T10:00:00Z', last(staleHistory), last(staleHistory), 40, Date.parse('2026-12-28T09:50:00Z'))).toBeNull();
    expect(resetBetween(staleHistory[0]!, staleHistory[1]!, 'a', 'w')).toBe(false);

    const upgradedHistory: HistorySample[] = [
      { ...at('2026-12-28T10:00:00Z', '2027-01-02T10:00:00Z', 80), plans: { a: 'pro:5' } },
      { ...at('2026-12-28T10:05:00Z', '2027-01-02T10:00:00Z', 20), plans: { a: 'max:20' } },
    ];
    expect(earlyResetFor(upgradedHistory, 'a', 'w', '2027-01-02T10:00:00Z', last(upgradedHistory), last(upgradedHistory), 20, null, 'max:20')).toBeNull();
    expect(resetBetween(upgradedHistory[0]!, upgradedHistory[1]!, 'a', 'w')).toBe(false);
  });

  it('catches near-zero small drops (>=3% to <1%) and reflects in-place resets in consumedBetween while ignoring overage', () => {
    const smallNearZero = [
      at('2026-12-28T10:00:00Z', '2027-01-02T10:00:00Z', 3.5),
      at('2026-12-28T10:05:00Z', '2027-01-02T10:00:00Z', 0.2),
    ];
    expect(earlyResetFor(smallNearZero, 'a', 'w', '2027-01-02T10:00:00Z', last(smallNearZero), last(smallNearZero), 0.2)?.inPlace).toBe(true);

    const smallRefund = [
      at('2026-12-28T10:00:00Z', '2027-01-02T10:00:00Z', 2.5),
      at('2026-12-28T10:05:00Z', '2027-01-02T10:00:00Z', 0.5),
    ];
    expect(earlyResetFor(smallRefund, 'a', 'w', '2027-01-02T10:00:00Z', last(smallRefund), last(smallRefund), 0.5)).toBeNull();

    // In-place reset followed by immediate usage counts post-reset consumption instead of 0.
    const a = at('2026-12-28T21:16:30Z', '2027-01-02T22:43:55Z', 85);
    const b = at('2026-12-28T21:20:30Z', '2027-01-02T22:43:55Z', 10);
    expect(consumedBetween(a, b, 'a', 'w')).toBe(10);

    // Transient poll dip (81 -> 70 -> 82) is NOT treated as an early reset or a consumption jump.
    const dipHistory = [
      at('2026-12-28T10:00:00Z', '2027-01-02T10:00:00Z', 81),
      at('2026-12-28T10:15:00Z', '2027-01-02T10:00:00Z', 70),
      at('2026-12-28T10:30:00Z', '2027-01-02T10:00:00Z', 82),
    ];
    expect(earlyResetFor(dipHistory, 'a', 'w', '2027-01-02T10:00:00Z', last(dipHistory), last(dipHistory), 82)).toBeNull();
    expect(consumedBetween(dipHistory[0]!, dipHistory[1]!, 'a', 'w')).toBe(0);

    // Extra-spend (overage) cap increases are not resets.
    const overA: HistorySample = { at: a.at, used: { a: { overage: 50 } }, resets: { a: { overage: Date.parse('2027-01-02T22:43:55Z') } } };
    const overB: HistorySample = { at: b.at, used: { a: { overage: 25 } }, resets: { a: { overage: Date.parse('2027-01-02T22:43:55Z') } } };
    expect(consumedBetween(overA, overB, 'a', 'overage')).toBe(0);
  });

  it('supports proxy lastReset watermarks and sibling-corroborated 1%→0% resets', () => {
    const resetIso = '2027-01-02T22:43:55Z';
    const detectedIso = '2026-12-28T21:20:30Z';
    const now = Date.parse('2026-12-28T21:25:00Z');
    const fromWatermark = earlyResetFromWatermark({
      detectedAt: detectedIso, previousResetAt: resetIso, newResetAt: resetIso, previousUsedPercent: 85, newUsedPercent: 0,
    }, resetIso, now);
    expect(fromWatermark).toMatchObject({
      detectedAt: Date.parse(detectedIso), previousUsedPercent: 85, newUsedPercent: 0, inPlace: true,
    });
    // Watermark from an older window is ignored once the window rolls to a new resetsAt.
    expect(earlyResetFromWatermark({
      detectedAt: detectedIso, previousResetAt: resetIso, newResetAt: resetIso, previousUsedPercent: 85, newUsedPercent: 0,
    }, '2027-01-09T22:43:55Z', now)).toBeNull();

    // 1% -> 0% requires sibling corroboration.
    const onePercent = [at('2026-12-28T10:00:00Z', resetIso, 1), at('2026-12-28T10:05:00Z', resetIso, 0)];
    expect(earlyResetFor(onePercent, 'a', 'w', resetIso, last(onePercent), last(onePercent), 0, null, null, false)).toBeNull();
    expect(earlyResetFor(onePercent, 'a', 'w', resetIso, last(onePercent), last(onePercent), 0, null, null, true)?.inPlace).toBe(true);
  });

  it('preserves original idle early-reset identity when an on_use window reopens and drops regressing observedAt baselines', () => {
    // S2: 40% (13:00) -> 0% (null at 10:05) -> 1% (15:10 at 10:10) stays the exact 10:05 event.
    const idleHistory: HistorySample[] = [
      at('2026-12-28T10:00:00Z', '2026-12-28T13:00:00Z', 40),
      { at: '2026-12-28T10:05:00Z', used: { a: { w: 0 } }, resets: {} },
    ];
    const atIdle = earlyResetFor(idleHistory, 'a', 'w', null, Date.parse('2026-12-28T10:05:00Z'), Date.parse('2026-12-28T10:05:00Z'), 0);
    const reopenedHistory: HistorySample[] = [
      ...idleHistory,
      at('2026-12-28T10:10:00Z', '2026-12-28T15:10:00Z', 1),
    ];
    const atReopen = earlyResetFor(reopenedHistory, 'a', 'w', '2026-12-28T15:10:00Z', Date.parse('2026-12-28T10:10:00Z'), Date.parse('2026-12-28T10:10:00Z'), 1);
    expect(atReopen).toEqual(atIdle);

    // S5: 50% (obs 10:00) -> stale 100% (obs 09:50) -> 52% (obs 10:10) must not use stale 100% as baseline.
    const regressedBaseline: HistorySample[] = [
      { ...at('2026-12-28T10:00:00Z', '2027-01-02T10:00:00Z', 50), observed: { a: { w: Date.parse('2026-12-28T10:00:00Z') } } },
      { ...at('2026-12-28T10:05:00Z', '2027-01-02T10:00:00Z', 100), observed: { a: { w: Date.parse('2026-12-28T09:50:00Z') } } },
      { ...at('2026-12-28T10:10:00Z', '2027-01-02T10:00:00Z', 52), observed: { a: { w: Date.parse('2026-12-28T10:10:00Z') } } },
    ];
    expect(earlyResetFor(regressedBaseline, 'a', 'w', '2027-01-02T10:00:00Z', last(regressedBaseline), last(regressedBaseline), 52, Date.parse('2026-12-28T10:10:00Z'))).toBeNull();
  });
});
