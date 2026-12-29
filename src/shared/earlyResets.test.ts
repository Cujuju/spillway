import { describe, expect, it } from 'vitest';
import {
  buildEarlyResetAlert,
  earlyResetCollapseId,
  earlyResetRecoveryText,
  earlyResetWindowLabel,
  isEarlyResetDismissed,
  mergeEarlyResetDismissals,
  mergeRecordedEarlyResets,
  type ActiveEarlyReset,
  type EarlyResetDismissal,
  type RecordedEarlyReset,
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
      body: 'Weekly reset 2d 2h early',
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

  it('formats recovery deltas, builds deterministic cross-machine collapse IDs, and keeps mergeEarlyResetDismissals loop-free at cap', () => {
    expect(earlyResetRecoveryText(85.26, 0)).toBe('15% → 100%');
    expect(earlyResetRecoveryText(2, 0)).toBe('98% → 100%');
    expect(earlyResetRecoveryText(0, 0)).toBeNull();
    expect(earlyResetRecoveryText(40, 50)).toBeNull();

    const alertA = buildEarlyResetAlert([{
      provider: 'antigravity', accountKey: 'abcdef1234567890', credentialId: 'ag-1', accountId: 'ag-1',
      windowKey: 'ag_summary:gemini-weekly', label: 'Gemini · Weekly',
      detectedAt: BASE, previousResetAt: BASE + 5 * 86_400_000, newResetAt: BASE + 5 * 86_400_000,
      aheadByMs: 5 * 86_400_000 + 3_600_000, previousUsedPercent: 85.26, newUsedPercent: 0, inPlace: true,
    }])!;
    expect(alertA.body).toBe('Gemini · Weekly restored 15% → 100% (5d 1h early)');

    // Second machine polling 4 minutes later produces the exact same APNs collapse ID.
    const alertB = buildEarlyResetAlert([{
      provider: 'antigravity', accountKey: 'abcdef1234567890', credentialId: 'ag-mac', accountId: 'ag-mac',
      windowKey: 'ag_summary:gemini-weekly', label: 'Gemini · Weekly',
      detectedAt: BASE + 4 * 60_000, previousResetAt: BASE + 5 * 86_400_000, newResetAt: BASE + 5 * 86_400_000,
      aheadByMs: 5 * 86_400_000 + 3_600_000, previousUsedPercent: 85.26, newUsedPercent: 0, inPlace: true,
    }])!;
    expect(earlyResetCollapseId(alertA)).toBe(earlyResetCollapseId(alertB));
    expect(earlyResetCollapseId(alertA)).toMatch(/^[A-Za-z0-9_.-]{1,64}$/);

    // At cap, an incoming entry older than every retained entry is dropped and NOT reported in `added`.
    const existing: EarlyResetDismissal[] = [
      { provider: 'claude', accountKey: 'a', windowKey: 'w1', resetAt: BASE + 1000, dismissedAt: BASE + 10_000 },
      { provider: 'claude', accountKey: 'a', windowKey: 'w2', resetAt: BASE + 2000, dismissedAt: BASE + 20_000 },
    ];
    const stale: EarlyResetDismissal = { provider: 'claude', accountKey: 'a', windowKey: 'w0', resetAt: BASE + 500, dismissedAt: BASE + 1_000 };
    const { merged, added } = mergeEarlyResetDismissals(existing, [stale], 2);
    expect(merged).toHaveLength(2);
    expect(added).toEqual([]);

    // Multi-account alerts include masked account label.
    const namedAlert = buildEarlyResetAlert([{
      provider: 'claude', accountKey: 'acct-work', accountLabel: 'work@example.com', credentialId: 'c-1', accountId: 'c-1',
      windowKey: 'seven_day', label: 'Weekly',
      detectedAt: BASE, previousResetAt: BASE + 2 * 86_400_000, newResetAt: BASE + 7 * 86_400_000,
      aheadByMs: 2 * 86_400_000, previousUsedPercent: 80, newUsedPercent: 0,
    }])!;
    expect(namedAlert.body).toContain('•••@example.com · Weekly restored 20% → 100%');
    expect(namedAlert.body).not.toContain('work@example.com');

    // Recorded early resets merge idempotently and prune expired entries.
    const rec = (detectedAt: number, windowKey = 'seven_day'): RecordedEarlyReset => ({
      provider: 'claude', accountKey: 'acct-1', windowKey, label: 'Weekly',
      detectedAt, previousResetAt: detectedAt + 86_400_000, newResetAt: detectedAt + 7 * 86_400_000, aheadByMs: 86_400_000,
    });
    const oldRec = rec(BASE - 20 * 86_400_000, 'old');
    const freshRec = rec(BASE - 1000, 'fresh');
    const mergedRecs = mergeRecordedEarlyResets([oldRec], [freshRec, { ...freshRec }], BASE, 5);
    expect(mergedRecs.merged.map((r) => r.windowKey)).toEqual(['fresh']);
    expect(mergedRecs.added).toHaveLength(1);

    // S3: collapse IDs stay identical even across :30 and :00 polling boundaries.
    const t29 = Date.parse('2026-12-28T10:29:00Z');
    const t31 = Date.parse('2026-12-28T10:31:00Z');
    const boundaryA = buildEarlyResetAlert([{
      provider: 'antigravity', accountKey: 'abcdef1234567890', credentialId: 'ag-1', accountId: 'ag-1',
      windowKey: 'ag_summary:gemini-weekly', label: 'Gemini · Weekly',
      detectedAt: t29, previousResetAt: t29 + 5 * 86_400_000, newResetAt: t29 + 5 * 86_400_000,
      aheadByMs: 5 * 86_400_000, previousUsedPercent: 85, newUsedPercent: 0, inPlace: true,
    }])!;
    const boundaryB = buildEarlyResetAlert([{
      provider: 'antigravity', accountKey: 'abcdef1234567890', credentialId: 'ag-2', accountId: 'ag-2',
      windowKey: 'ag_summary:gemini-weekly', label: 'Gemini · Weekly',
      detectedAt: t31, previousResetAt: t31 + 5 * 86_400_000, newResetAt: t31 + 5 * 86_400_000,
      aheadByMs: 5 * 86_400_000, previousUsedPercent: 85, newUsedPercent: 0, inPlace: true,
    }])!;
    expect(earlyResetCollapseId(boundaryA)).toBe(earlyResetCollapseId(boundaryB));

    // S11: multi-account recovery copy stays within the relay's 320-char body cap while keeping all items.
    const longLabel = 'VeryLongAccountNameForProductionWorkspaceEnvironment123456';
    const longAlert = buildEarlyResetAlert([1, 2, 3].map((n) => ({
      provider: 'antigravity', accountKey: `acct-${n}`, accountLabel: `${longLabel}-${n}`, credentialId: `c-${n}`, accountId: `c-${n}`,
      windowKey: 'ag_summary:gemini-weekly', label: 'Gemini · Weekly',
      detectedAt: BASE, previousResetAt: BASE + 5 * 86_400_000, newResetAt: BASE + 5 * 86_400_000,
      aheadByMs: 5 * 86_400_000 + 3_600_000, previousUsedPercent: 85, newUsedPercent: 0, inPlace: true,
    })))!;
    expect(longAlert.body.length).toBeLessThanOrEqual(320);
    expect(longAlert.title.length).toBeLessThanOrEqual(160);
    expect(longAlert.items).toHaveLength(3);
  });
});
