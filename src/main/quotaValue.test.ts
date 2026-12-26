import { describe, expect, it } from 'vitest';
import { MONTH_FROM_WEEK, WEEK_MS } from '@shared/quotaValue';
import { estimateQuotaWindows, planReachForCombo, type QuotaCredentialContext } from './quotaValue';
import { db, BASE, MIN, HOUR, DAY_MIN, insertReq, sample, agCred, claudeCred } from './quotaValue.fixture';
import { quotaSnapshot } from './quotaSamples';

describe('estimateQuotaWindows', () => {
  it('refreshes snapshot estimates on credential, spend, sample and basis changes', () => {
    const reading = (minutes: number, used: number) => sample(minutes, { [agCred.id]: { 'ag_summary:gemini-5h': used } });
    const samples = quotaSnapshot([reading(0, 10), reading(60, 20)]);
    const quota = { credentials: [agCred], samples };
    insertReq(10, { costUsd: 8 });
    const first = estimateQuotaWindows(db, quota);
    expect(first[0]!.estimate.observedUsd).toBe(8);
    first.length = 0;
    expect(estimateQuotaWindows(db, quota)[0]!.estimate.observedUsd).toBe(8);
    const credentials = [{ ...agCred, planLabel: 'changed' }];
    expect(estimateQuotaWindows(db, { samples, credentials })[0]!.planLabel).toBe('changed');
    insertReq(20, { costUsd: 4 });
    expect(estimateQuotaWindows(db, { samples, credentials })[0]!.estimate.observedUsd).toBe(12);
    const updated = quotaSnapshot([reading(0, 10), reading(60, 30)]);
    expect(estimateQuotaWindows(db, { samples: updated, credentials })[0]!.estimate.observedPercent).toBe(20);
    const plans = { remote: new Map() };
    expect(estimateQuotaWindows(db, quota, plans)).toEqual(estimateQuotaWindows(db, { ...quota, samples: [...samples] }, plans));
  });

  it('computes $/100%, median, IQR and excludes early provider resets', () => {
    const r5A = BASE + 5 * HOUR;
    const rwA = BASE + 7 * 24 * HOUR;
    const r5B = BASE + 10 * HOUR;
    const rwB = BASE + 8 * 24 * HOUR;

    // Interval 1 (0..60): $14 for +10% 5h ($140/5h) and +2.5% wk ($560/wk).
    insertReq(10, { costUsd: 6 });
    insertReq(40, { costUsd: 8 });
    // Reset-crossing stretch (60..120): Google resets early partway through; must be skipped completely.
    insertReq(70, { costUsd: 99 });
    insertReq(110, { costUsd: 5 });
    // Interval 2 (120..180): $15 for +10% 5h ($150/5h) and +2.5% wk ($600/wk).
    insertReq(150, { costUsd: 15 });

    const samples = [
      sample(0, { [agCred.id]: { 'ag_summary:gemini-5h': 10, 'ag_summary:gemini-weekly': 20 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5A, 'ag_summary:gemini-weekly': rwA } }),
      // Flat repeat stays anchored at minute 0.
      sample(30, { [agCred.id]: { 'ag_summary:gemini-5h': 10, 'ag_summary:gemini-weekly': 20 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5A, 'ag_summary:gemini-weekly': rwA } }),
      sample(60, { [agCred.id]: { 'ag_summary:gemini-5h': 20, 'ag_summary:gemini-weekly': 22.5 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5A, 'ag_summary:gemini-weekly': rwA } }),
      // Early reset: both reset timestamps jump and weekly drops from 22.5 -> 4.
      sample(120, { [agCred.id]: { 'ag_summary:gemini-5h': 15, 'ag_summary:gemini-weekly': 4 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5B, 'ag_summary:gemini-weekly': rwB } }),
      sample(180, { [agCred.id]: { 'ag_summary:gemini-5h': 25, 'ag_summary:gemini-weekly': 6.5 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5B, 'ag_summary:gemini-weekly': rwB } }),
    ];

    const out = estimateQuotaWindows(db, { samples, credentials: [agCred] });
    // Per-model ag:* keys are ignored so only summary buckets remain.
    expect(out.map((s) => s.windowKey).sort()).toEqual(['ag_summary:gemini-5h', 'ag_summary:gemini-weekly']);

    const fiveH = out.find((s) => s.windowKey === 'ag_summary:gemini-5h')!.estimate;
    expect(fiveH.intervals).toBe(2);
    expect(fiveH.observedPercent).toBeCloseTo(20);
    expect(fiveH.observedUsd).toBeCloseTo(29);
    expect(fiveH.usdPerFull).toBeCloseTo(145);
    expect(fiveH.medianUsdPerFull).toBeCloseTo(145);
    expect(fiveH.iqr[0]).toBeCloseTo(142.5);
    expect(fiveH.iqr[1]).toBeCloseTo(147.5);
    expect(fiveH.unmatchedIntervals).toBe(0);

    const wk = out.find((s) => s.windowKey === 'ag_summary:gemini-weekly')!.estimate;
    expect(wk.usdPerFull).toBeCloseTo(580);

    const reach = planReachForCombo(out, 'antigravity', 'gemini-4-neon', new Map([['ag-1', 29]]), null)!;
    expect(reach.weekly?.usdPerFull).toBeCloseTo(580);
    expect(reach.monthlyUsd).toBeCloseTo(580 * MONTH_FROM_WEEK);
    expect(reach.plans).toEqual(['Ultra']);
    expect(reach.accounts).toBe(1);
  });

  it('skips cap-clamped 100% jumps, zero-local-spend jumps, unpriced intervals, and pre-retention samples', () => {
    const r5Prev = BASE - DAY_MIN * MIN + 5 * HOUR;
    const r5 = BASE + 5 * HOUR;
    // Earliest retained request is on BASE's day -> previous day's interval must be excluded as pre-retention.
    insertReq(75, { costUsd: 20 }); // Clean interval 60..90: +10% -> $200/5h.
    // Interval 90..120 has $0 local spend -> counted as unmatchedIntervals, excluded from $/100%.
    // Interval 120..150 has an unpriced model -> excluded.
    insertReq(135, { model: 'gemini-unpriced-experimental', effectiveModel: 'gemini-unpriced-experimental', costUsd: undefined });
    // Interval 150..180 hits 100% cap -> excluded so clamping doesn't overstate $/100%.
    insertReq(165, { costUsd: 40 });

    const samples = [
      sample(-DAY_MIN, { [agCred.id]: { 'ag_summary:gemini-5h': 0 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5Prev } }),
      sample(-DAY_MIN + 30, { [agCred.id]: { 'ag_summary:gemini-5h': 10 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5Prev } }),
      sample(60, { [agCred.id]: { 'ag_summary:gemini-5h': 10 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5 } }),
      sample(90, { [agCred.id]: { 'ag_summary:gemini-5h': 20 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5 } }),
      sample(120, { [agCred.id]: { 'ag_summary:gemini-5h': 35 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5 } }),
      sample(150, { [agCred.id]: { 'ag_summary:gemini-5h': 45 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5 } }),
      sample(180, { [agCred.id]: { 'ag_summary:gemini-5h': 100 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5 } }),
    ];

    const out = estimateQuotaWindows(db, { samples, credentials: [agCred] });
    expect(out).toHaveLength(1);
    expect(out[0]!.estimate.usdPerFull).toBeCloseTo(200);
    expect(out[0]!.estimate.intervals).toBe(1);
    expect(out[0]!.estimate.unmatchedIntervals).toBe(1);
  });

  it('coalesces 1% integer ticks and weights multi-account tiers by combo spend while respecting account scope', () => {
    const rw = BASE + 7 * 24 * HOUR;
    const c20 = claudeCred('claude-20x.json', 'c-20', 'Max 20x');
    const c5 = claudeCred('claude-5x.json', 'c-5', 'Max 5x');

    // Max 20x: two 1% ticks totaling $28 ($1,400/wk).
    insertReq(10, { provider: 'claude', authIndex: 'c-20', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 10 });
    insertReq(20, { provider: 'claude', authIndex: 'c-20', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 18 });
    // Max 5x: one 2% tick totaling $7 ($350/wk).
    insertReq(15, { provider: 'claude', authIndex: 'c-5', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 7 });

    const samples = [
      sample(0, { [c20.id]: { seven_day: 10 }, [c5.id]: { seven_day: 10 } }, { [c20.id]: { seven_day: rw }, [c5.id]: { seven_day: rw } }),
      sample(15, { [c20.id]: { seven_day: 11 }, [c5.id]: { seven_day: 10 } }, { [c20.id]: { seven_day: rw }, [c5.id]: { seven_day: rw } }),
      sample(30, { [c20.id]: { seven_day: 12 }, [c5.id]: { seven_day: 12 } }, { [c20.id]: { seven_day: rw }, [c5.id]: { seven_day: rw } }),
    ];

    const out = estimateQuotaWindows(db, { samples, credentials: [c20, c5] });
    // Two 1% ticks coalesced into 1 interval of 2% ($1,400/wk).
    expect(out.find((s) => s.authIndex === 'c-20')!.estimate.intervals).toBe(1);
    expect(out.find((s) => s.authIndex === 'c-20')!.estimate.usdPerFull).toBeCloseTo(1400);

    // Spend-weighted across both accounts: 80% on 20x ($1400) + 20% on 5x ($350) = $1190/wk.
    const mixed = planReachForCombo(out, 'claude', 'claude-opus-5-5', new Map([['c-20', 28], ['c-5', 7]]), null)!;
    expect(mixed.weekly?.usdPerFull).toBeCloseTo(1190);
    expect(mixed.plans).toEqual(['Max 20x', 'Max 5x']);
    expect(mixed.accounts).toBe(2);

    // Scoped to only the 20x account isolates $1,400/wk.
    const only20 = planReachForCombo(out, 'claude', 'claude-opus-5-5', new Map([['c-20', 28], ['c-5', 7]]), new Set(['c-20']))!;
    expect(only20.weekly?.usdPerFull).toBeCloseTo(1400);
    expect(only20.plans).toEqual(['Max 20x']);
    expect(only20.accounts).toBe(1);
  });

  it('does not inflate a clean single-machine estimate when cached flat readings repeat', () => {
    const rw = BASE + WEEK_MS;
    const claude = claudeCred('claude-cached.json', 'c-cached', 'Pro');
    // 5-min readings 10, 13, 13 (cached at min 5), 16, 19 with $5.40 requests at minutes 2, 6, 18 (true $180/100%).
    insertReq(2, { provider: 'claude', authIndex: 'c-cached', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 5.4 });
    insertReq(6, { provider: 'claude', authIndex: 'c-cached', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 5.4 });
    insertReq(18, { provider: 'claude', authIndex: 'c-cached', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 5.4 });
    const samples = [
      sample(0, { [claude.id]: { seven_day: 10 } }, { [claude.id]: { seven_day: rw } }, { [claude.id]: { seven_day: BASE } }),
      sample(5, { [claude.id]: { seven_day: 13 } }, { [claude.id]: { seven_day: rw } }, { [claude.id]: { seven_day: BASE + 5 * MIN } }),
      sample(10, { [claude.id]: { seven_day: 13 } }, { [claude.id]: { seven_day: rw } }, { [claude.id]: { seven_day: BASE + 5 * MIN } }),
      sample(15, { [claude.id]: { seven_day: 16 } }, { [claude.id]: { seven_day: rw } }, { [claude.id]: { seven_day: BASE + 15 * MIN } }),
      sample(20, { [claude.id]: { seven_day: 19 } }, { [claude.id]: { seven_day: rw } }, { [claude.id]: { seven_day: BASE + 20 * MIN } }),
    ];
    const out = estimateQuotaWindows(db, { samples, credentials: [claude] });
    expect(out[0]!.estimate.usdPerFull).toBeCloseTo(180);
  });

  it.each([
    { provider: 'claude', cred: claudeCred('claude-obs.json', 'c-obs', 'Pro'), windowKey: 'seven_day', model: 'claude-opus-5-5' },
    { provider: 'antigravity', cred: agCred, windowKey: 'ag_summary:gemini-weekly', model: 'gemini-4-neon' },
  ])('judges settlement against per-window observation time when a changed $provider reading is cached', ({ provider, cred, windowKey, model }) => {
    const rw = BASE + WEEK_MS;
    for (const minute of [1, 3.7, 6, 11]) {
      insertReq(minute, { provider, authIndex: cred.authIndex, model, effectiveModel: model, costUsd: 5.4 });
    }
    const withObserved = [
      sample(0, { [cred.id]: { [windowKey]: 10 } }, { [cred.id]: { [windowKey]: rw } }, { [cred.id]: { [windowKey]: BASE } }),
      // Fetched at minute 5, but observed by the proxy at minute 2.5 (before the minute-3.7 request).
      sample(5, { [cred.id]: { [windowKey]: 13 } }, { [cred.id]: { [windowKey]: rw } }, { [cred.id]: { [windowKey]: BASE + 2.5 * MIN } }),
      sample(10, { [cred.id]: { [windowKey]: 19 } }, { [cred.id]: { [windowKey]: rw } }, { [cred.id]: { [windowKey]: BASE + 10 * MIN } }),
      sample(15, { [cred.id]: { [windowKey]: 22 } }, { [cred.id]: { [windowKey]: rw } }, { [cred.id]: { [windowKey]: BASE + 15 * MIN } }),
    ];
    expect(estimateQuotaWindows(db, { samples: withObserved, credentials: [cred] })[0]!.estimate.usdPerFull).toBeCloseTo(180);

    // Samples without per-window observation timestamps stay on the pooled estimate and do not inflate.
    const legacy = withObserved.map(({ observed: _obs, ...rest }) => rest);
    expect(estimateQuotaWindows(db, { samples: legacy, credentials: [cred] })[0]!.estimate.usdPerFull).toBeCloseTo(180);
  });

  it('anchors rolled synthetic zeros at the reset boundary instead of a newer pre-reset observation', () => {
    const rA = BASE + 10 * MIN;
    const rB = rA + WEEK_MS;
    const claude = claudeCred('claude-reset.json', 'c-reset', 'Pro');
    // Pre-reset spend at 9.5m belongs to the old window; post-reset spend at 12m belongs to the new window ($180/100%).
    insertReq(9.5, { provider: 'claude', authIndex: 'c-reset', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 5.4 });
    insertReq(12, { provider: 'claude', authIndex: 'c-reset', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 5.4 });
    const samples = [
      sample(0, { [claude.id]: { seven_day: 80 } }, { [claude.id]: { seven_day: rA } }, { [claude.id]: { seven_day: BASE } }),
      // First poll after reset carries a synthetic 0 with an observation from minute 9 (newer than minute 0, still before rA at minute 10).
      sample(11, { [claude.id]: { seven_day: 0 } }, { [claude.id]: { seven_day: rB } }, { [claude.id]: { seven_day: BASE + 9 * MIN } }),
      sample(15, { [claude.id]: { seven_day: 3 } }, { [claude.id]: { seven_day: rB } }, { [claude.id]: { seven_day: BASE + 15 * MIN } }),
    ];
    const out = estimateQuotaWindows(db, { samples, credentials: [claude] });
    expect(out[0]!.estimate.usdPerFull).toBeCloseTo(180);
  });

  it('keeps an idle 0% on_use window waking up after more than 2 hours', () => {
    const r5 = BASE + 9 * HOUR;
    insertReq(230, { costUsd: 14 });
    const samples = [
      sample(0, { [agCred.id]: { 'ag_summary:gemini-5h': 0 } }, { [agCred.id]: {} }),
      sample(240, { [agCred.id]: { 'ag_summary:gemini-5h': 10 } }, { [agCred.id]: { 'ag_summary:gemini-5h': r5 } }),
    ];
    const out = estimateQuotaWindows(db, { samples, credentials: [agCred] });
    expect(out).toHaveLength(1);
    expect(out[0]!.estimate.usdPerFull).toBeCloseTo(140);
  });

  it('infers windows from usage history when live cred.windows is empty (e.g. after restart or expired token)', () => {
    const rw = BASE + 7 * 24 * HOUR;
    const staleClaude: QuotaCredentialContext = { id: 'claude-stale.json', authIndex: 'c-stale', provider: 'claude', planLabel: 'Max 5x', windows: [] };
    insertReq(10, { provider: 'claude', authIndex: 'c-stale', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 28 });
    insertReq(20, { provider: 'claude', authIndex: 'c-stale', model: 'claude-fable-5-2', effectiveModel: 'claude-fable-5-2', costUsd: 14 });
    const samples = [
      sample(0, { [staleClaude.id]: { seven_day: 10, seven_day_fable: 10 } }, { [staleClaude.id]: { seven_day: rw, seven_day_fable: rw } }),
      sample(30, { [staleClaude.id]: { seven_day: 14, seven_day_fable: 14 } }, { [staleClaude.id]: { seven_day: rw, seven_day_fable: rw } }),
    ];
    const out = estimateQuotaWindows(db, { samples, credentials: [staleClaude] });
    const opus = planReachForCombo(out, 'claude', 'claude-opus-5-5', new Map([['c-stale', 28]]), null)!;
    const fable = planReachForCombo(out, 'claude', 'claude-fable-5-2', new Map([['c-stale', 14]]), null)!;
    expect(opus.weekly?.usdPerFull).toBeCloseTo(1400);
    expect(fable.weekly?.usdPerFull).toBeCloseTo(350);
  });
});
