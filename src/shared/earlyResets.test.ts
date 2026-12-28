import { describe, expect, it } from 'vitest';
import {
  buildEarlyResetAlert,
  earlyResetWindowLabel,
  isEarlyResetDismissed,
  mergeEarlyResetDismissals,
  type ActiveEarlyReset,
  type EarlyResetDismissal,
} from './earlyResets';

const BASE = Date.parse('2026-12-01T12:00:00Z');

describe('earlyResets', () => {
  it('matches dismissals within RESET_READING_TOLERANCE_MS across machines', () => {
    const dismissals: EarlyResetDismissal[] = [
      { provider: 'claude', accountKey: 'hash-a', windowKey: 'seven_day', resetAt: BASE, dismissedAt: BASE },
    ];
    // 5 seconds of clock/polling skew between MacBook and MacBook AMD still matches.
    expect(isEarlyResetDismissed(dismissals, {
      provider: 'claude', accountKey: 'hash-a', windowKey: 'seven_day', resetAt: BASE + 5_000,
    })).toBe(true);
    // A later weekly window does not match.
    expect(isEarlyResetDismissed(dismissals, {
      provider: 'claude', accountKey: 'hash-a', windowKey: 'seven_day', resetAt: BASE + 7 * 86_400_000,
    })).toBe(false);
    // Different account does not match.
    expect(isEarlyResetDismissed(dismissals, {
      provider: 'claude', accountKey: 'hash-b', windowKey: 'seven_day', resetAt: BASE,
    })).toBe(false);
  });

  it('merges dismissals idempotently and caps retention', () => {
    const a: EarlyResetDismissal = { provider: 'claude', accountKey: 'k1', windowKey: 'five_hour', resetAt: BASE, dismissedAt: 100 };
    const aSkew: EarlyResetDismissal = { provider: 'claude', accountKey: 'k1', windowKey: 'five_hour', resetAt: BASE + 2_000, dismissedAt: 200 };
    const b: EarlyResetDismissal = { provider: 'codex', accountKey: 'k2', windowKey: 'seven_day', resetAt: BASE, dismissedAt: 300 };

    const first = mergeEarlyResetDismissals([a], [aSkew, b], 2);
    expect(first.added).toEqual([b]);
    expect(first.merged).toEqual([a, b]);

    const c: EarlyResetDismissal = { provider: 'claude', accountKey: 'k3', windowKey: 'seven_day', resetAt: BASE, dismissedAt: 400 };
    const second = mergeEarlyResetDismissals(first.merged, [c], 2);
    expect(second.merged).toEqual([b, c]);
  });

  it('builds a concise single and multi early-reset alert', () => {
    const one: ActiveEarlyReset = {
      provider: 'claude', accountKey: 'k1', credentialId: 'c1', accountId: 'a1',
      windowKey: 'seven_day', label: 'Weekly', detectedAt: BASE, previousResetAt: BASE + 50 * 3_600_000,
      newResetAt: BASE + 7 * 86_400_000, aheadByMs: 50 * 3_600_000,
    };
    expect(buildEarlyResetAlert([one])).toEqual({
      title: 'Claude reset early',
      body: 'Weekly reset 2d 2h ahead of schedule',
      detectedAt: BASE / 1000,
      items: [{ provider: 'claude', accountKey: 'k1', windowKey: 'seven_day', resetAt: one.newResetAt }],
    });

    const two: ActiveEarlyReset = {
      ...one, provider: 'codex', accountKey: 'k2', windowKey: 'five_hour', label: '5-hour', aheadByMs: 90 * 60_000,
    };
    const multi = buildEarlyResetAlert([one, two]);
    expect(multi?.title).toBe('2 early resets');
    expect(multi?.body).toBe('Claude Weekly (2d 2h early) · Codex 5-hour (1h 30m early)');
    expect(multi?.items).toHaveLength(2);
  });

  it('distinguishes separate in-place resets sharing the same resetAt while tolerating cross-machine poll skew', () => {
    const monday = BASE;
    const thursday = BASE + 3 * 86_400_000;
    const weeklyReset = BASE + 7 * 86_400_000;
    const dismissals: EarlyResetDismissal[] = [{
      provider: 'antigravity', accountKey: 'hash-ag', windowKey: 'ag_summary:gemini-weekly',
      resetAt: weeklyReset, detectedAt: monday, inPlace: true, dismissedAt: monday + 1_000,
    }];
    // 4-minute poll skew across MacBook & AMD matches the same in-place reset.
    expect(isEarlyResetDismissed(dismissals, {
      provider: 'antigravity', accountKey: 'hash-ag', windowKey: 'ag_summary:gemini-weekly',
      resetAt: weeklyReset, detectedAt: monday + 4 * 60_000, inPlace: true,
    })).toBe(true);
    // A second in-place reset 3 days later in the same week is NOT dismissed.
    expect(isEarlyResetDismissed(dismissals, {
      provider: 'antigravity', accountKey: 'hash-ag', windowKey: 'ag_summary:gemini-weekly',
      resetAt: weeklyReset, detectedAt: thursday, inPlace: true,
    })).toBe(false);
    expect(earlyResetWindowLabel('antigravity', 'ag_summary:gemini-weekly', 'Weekly')).toBe('Gemini · Weekly');
    expect(earlyResetWindowLabel('antigravity', 'ag_summary:3p-weekly', 'Claude & GPT · Weekly')).toBe('Claude & GPT · Weekly');
  });
});
