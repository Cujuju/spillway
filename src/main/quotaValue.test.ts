import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { localDay } from '@shared/activityCounts';
import { FIVE_HOUR_MS, MONTH_FROM_WEEK, WEEK_MS } from '@shared/quotaValue';
import type { ActivityEvent, HistorySample } from '@shared/types';
import { openActivityDb, type Db } from './activityDb';
import { estimateQuotaWindows, planReachForCombo, type QuotaCredentialContext } from './quotaValue';

const dir = mkdtempSync(path.join(tmpdir(), 'spillway-quota-value-'));
let db: Db;
let seq = 0;

beforeEach(() => {
  db = openActivityDb(path.join(dir, `${seq++}.db`), 'cd'.repeat(32));
});
afterEach(() => db.close());
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const BASE = new Date(2026, 10, 23, 10, 0, 0, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY_MIN = 24 * 60;
const at = (minutes: number) => new Date(BASE + minutes * MIN).toISOString();

function insertReq(minutes: number, patch: Partial<ActivityEvent> & { costUsd?: number }): void {
  const e: ActivityEvent & { costUsd?: number } = {
    at: at(minutes),
    requestId: `q${seq++}`,
    selectionId: null,
    upstreamId: null,
    source: 'proxy',
    provider: 'antigravity',
    model: 'gemini-4-neon',
    effectiveModel: 'gemini-4-neon',
    reasoningEffort: 'medium',
    authIndex: 'ag-1',
    stream: true,
    failed: false,
    statusCode: 200,
    error: null,
    latencyMs: 10,
    ttftMs: 1,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    sessionId: null,
    movedFrom: null,
    userAgent: null,
    client: 'antigravity-acp',
    ...patch,
  };
  db.prepare('INSERT INTO requests (day, failed, event) VALUES (?, ?, ?)').run(localDay(Date.parse(e.at)), e.failed ? 1 : 0, JSON.stringify(e));
}

function sample(
  minutes: number,
  used: HistorySample['used'],
  resets?: HistorySample['resets'],
  observed?: HistorySample['observed'],
): HistorySample {
  return {
    at: at(minutes),
    used,
    ...(resets ? { resets } : {}),
    ...(observed ? { observed } : {}),
  };
}

const agCred: QuotaCredentialContext = {
  id: 'antigravity-a.json',
  authIndex: 'ag-1',
  provider: 'antigravity',
  planLabel: 'Ultra',
  windows: [
    { key: 'ag_summary:gemini-5h', durationMs: FIVE_HOUR_MS, scoped: true },
    { key: 'ag_summary:gemini-weekly', durationMs: WEEK_MS, scoped: true },
    { key: 'ag_summary:3p-5h', durationMs: FIVE_HOUR_MS, scoped: true },
    { key: 'ag_summary:3p-weekly', durationMs: WEEK_MS, scoped: true },
    { key: 'ag:gemini-4-neon-medium', durationMs: FIVE_HOUR_MS, scoped: true },
  ],
};

const claudeCred = (id: string, authIndex: string, planLabel: string): QuotaCredentialContext => ({
  id,
  authIndex,
  provider: 'claude',
  planLabel,
  windows: [
    { key: 'five_hour', durationMs: FIVE_HOUR_MS, scoped: false },
    { key: 'seven_day', durationMs: WEEK_MS, scoped: false },
    { key: 'seven_day_fable', durationMs: WEEK_MS, scoped: true },
  ],
});

const TELEMETRY_USD_PER_FULL = 180;
const MAX_TELEMETRY_RELATIVE_ERROR = 0.05;

function expectTelemetryValue(value: number): void {
  const error = Math.abs(value / TELEMETRY_USD_PER_FULL - 1);
  expect(error).toBeLessThanOrEqual(MAX_TELEMETRY_RELATIVE_ERROR);
}

function telemetryFixture(provider: 'claude' | 'codex', coupled = false, pollMinutes = 1) {
  const windowKey = provider === 'claude' ? 'seven_day' : 'secondary';
  const model = provider === 'claude' ? 'claude-opus-5-5' : 'gpt-5.4';
  const cred: QuotaCredentialContext = {
    id: 'telemetry.json', authIndex: 'telemetry', provider, planLabel: 'Pro',
    windows: [{ key: windowKey, durationMs: WEEK_MS, scoped: false }],
  };
  let minute = 0, used = 10, fableUsed = 0, totalUsd = 0;
  const resets = { [cred.id]: { [windowKey]: BASE + WEEK_MS, seven_day_fable: BASE + WEEK_MS } };
  const reading = () => {
    const obsAt = BASE + minute * MIN;
    return sample(minute, {
      [cred.id]: { [windowKey]: used, ...(coupled ? { seven_day_fable: fableUsed } : {}) },
    }, resets, {
      [cred.id]: { [windowKey]: obsAt, ...(coupled ? { seven_day_fable: obsAt } : {}) },
    });
  };
  const samples = [reading()];
  const poll = (gain: number, localPoints: number, options?: { fableGain?: number; late?: boolean; latencyMs?: number }) => {
    const { fableGain = 0, late = false, latencyMs = 10 } = options ?? {};
    const requestMinute = minute + (late ? pollMinutes - 5 / 60 : pollMinutes / 2);
    const costUsd = localPoints * TELEMETRY_USD_PER_FULL / 100;
    if (costUsd > 0) {
      insertReq(requestMinute, { provider, model, effectiveModel: model, authIndex: cred.authIndex, costUsd, latencyMs });
    }
    totalUsd += costUsd;
    minute += pollMinutes;
    used += gain;
    fableUsed += fableGain;
    samples.push(reading());
  };
  const reach = () => planReachForCombo(estimateQuotaWindows(db, { samples, credentials: [cred] }),
    provider, model, new Map([[cred.authIndex, totalUsd]]), null)!;
  return { poll, reach };
}

describe('estimateQuotaWindows', () => {
  it.each([1, 2, 3])('keeps a clean account accurate through consecutive reporting delays (count %i)', (delays) => {
    const { poll, reach } = telemetryFixture('claude');
    poll(3, 3);
    for (let i = 0; i < delays; i++) {
      poll(i === 0 ? 0 : 3, 3, { late: true });
    }
    poll(6, 3);
    poll(3, 3);
    expectTelemetryValue(reach().weekly!.usdPerFull);
  });

  it.each([
    ['codex', false],
    ['claude', false],
    ['claude', true],
  ] as const)('recovers shared %s Plan Reach with remote bursts and lag (coupled: %s)', (provider, coupled) => {
    const { poll, reach } = telemetryFixture(provider, coupled, 5);
    const remoteBurst = () => poll(coupled ? 10 : 8, 1, { fableGain: coupled ? 4 : 0 });
    for (let i = 0; i < 3; i++) remoteBurst();
    for (let i = 0; i < 7; i++) {
      if (i % 3 === 0) {
        poll(1, 4, { late: true });
        poll(6, 3);
      } else {
        poll(3, 3);
      }
    }
    for (let i = 0; i < 3; i++) remoteBurst();
    const plan = reach();
    expectTelemetryValue(plan.weekly!.usdPerFull);
    expect(plan.monthlyUsd).toBeCloseTo(plan.weekly!.usdPerFull * MONTH_FROM_WEEK);
  });

  it.each([1, 2])('keeps a request spanning quota polls from inflating Plan Reach (boundaries %i)', (boundaries) => {
    const pollMinutes = 5;
    const { poll, reach } = telemetryFixture('codex', false, pollMinutes);
    poll(3, 3);
    // It starts halfway through the first poll interval and finishes after the last boundary.
    poll(0, 3, { latencyMs: (boundaries - 0.5) * pollMinutes * MIN + MIN / 2 });
    for (let i = 1; i < boundaries; i++) poll(0, 0);
    poll(3, 0);
    poll(3, 3);
    expectTelemetryValue(reach().weekly!.usdPerFull);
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

  it('attributes Antigravity 3P vs Gemini and isolates Claude non-Fable seven_day by subtracting 50% of seven_day_fable', () => {
    const r5 = BASE + 5 * HOUR;
    const rw = BASE + 7 * 24 * HOUR;
    const claude = claudeCred('claude-1.json', 'c-1', 'Max 20x');

    // Antigravity: Gemini spend ($10) + 3P Claude spend ($25) in the same interval.
    insertReq(10, { provider: 'antigravity', authIndex: 'ag-1', model: 'gemini-4-neon', effectiveModel: 'gemini-4-neon', costUsd: 10 });
    insertReq(20, { provider: 'antigravity', authIndex: 'ag-1', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 25 });
    // Opus $28 (+2% 7d) + Fable $14 (+4% fable, +2% 7d) -> +4% 7d total; net non-Fable = +2% ($1,400/wk).
    insertReq(15, { provider: 'claude', authIndex: 'c-1', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 28 });
    insertReq(25, { provider: 'claude', authIndex: 'c-1', model: 'claude-fable-5-2', effectiveModel: 'claude-fable-5-2', costUsd: 14 });
    // Pure non-Fable and pure Fable five_hour intervals to verify separate 5-hour estimates.
    insertReq(55, { provider: 'claude', authIndex: 'c-1', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 20 });
    insertReq(85, { provider: 'claude', authIndex: 'c-1', model: 'claude-fable-5-2', effectiveModel: 'claude-fable-5-2', costUsd: 10 });

    const samples = [
      sample(0, {
        [agCred.id]: { 'ag_summary:gemini-weekly': 10, 'ag_summary:3p-weekly': 10 },
        [claude.id]: { five_hour: 10, seven_day: 10, seven_day_fable: 10 },
      }, {
        [agCred.id]: { 'ag_summary:gemini-weekly': rw, 'ag_summary:3p-weekly': rw },
        [claude.id]: { five_hour: r5, seven_day: rw, seven_day_fable: rw },
      }),
      sample(40, {
        [agCred.id]: { 'ag_summary:gemini-weekly': 12, 'ag_summary:3p-weekly': 20 },
        [claude.id]: { five_hour: 20, seven_day: 14, seven_day_fable: 14 },
      }, {
        [agCred.id]: { 'ag_summary:gemini-weekly': rw, 'ag_summary:3p-weekly': rw },
        [claude.id]: { five_hour: r5, seven_day: rw, seven_day_fable: rw },
      }),
      // Pure Opus 5h step: +10% 5h for $20 ($200/5h).
      sample(70, {
        [claude.id]: { five_hour: 30, seven_day: 14, seven_day_fable: 14 },
      }, {
        [claude.id]: { five_hour: r5, seven_day: rw, seven_day_fable: rw },
      }),
      // Pure Fable 5h step: +10% 5h for $10 ($100/5h).
      sample(100, {
        [claude.id]: { five_hour: 40, seven_day: 14, seven_day_fable: 14 },
      }, {
        [claude.id]: { five_hour: r5, seven_day: rw, seven_day_fable: rw },
      }),
    ];

    const out = estimateQuotaWindows(db, { samples, credentials: [agCred, claude] });
    const agGemini = planReachForCombo(out, 'antigravity', 'gemini-4-neon', new Map([['ag-1', 10]]), null)!;
    const ag3p = planReachForCombo(out, 'antigravity', 'claude-opus-5-5', new Map([['ag-1', 25]]), null)!;
    const claudeOpus = planReachForCombo(out, 'claude', 'claude-opus-5-5', new Map([['c-1', 48]]), null)!;
    const claudeFable = planReachForCombo(out, 'claude', 'claude-fable-5-2', new Map([['c-1', 24]]), null)!;

    expect(agGemini.weekly?.usdPerFull).toBeCloseTo(500);
    expect(ag3p.weekly?.usdPerFull).toBeCloseTo(250);
    expect(claudeOpus.weekly?.usdPerFull).toBeCloseTo(1400);
    expect(claudeFable.weekly?.usdPerFull).toBeCloseTo(350);
    expect(claudeOpus.fiveHour?.usdPerFull).toBeCloseTo(200);
    expect(claudeFable.fiveHour?.usdPerFull).toBeCloseTo(100);
  });

  it('ignores transient poll dips while accepting mid-window Fable reset credits', () => {
    const rw = BASE + 7 * 24 * HOUR;
    const claude = claudeCred('claude-1.json', 'c-1', 'Max 5x');

    // Step 1 (0..30): Fable ticks +1% while seven_day stays flat (0.5% fractional carryover).
    insertReq(10, { provider: 'claude', authIndex: 'c-1', model: 'claude-fable-5-2', effectiveModel: 'claude-fable-5-2', costUsd: 4 });
    // Step 2 (30..60): Opus spends $35 -> seven_day +3% (2.5% net non-Fable = $1,400/wk).
    insertReq(45, { provider: 'claude', authIndex: 'c-1', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 35 });
    // Step 3 (60..90): Transient poll dip on seven_day_fable (81 -> 70 -> 82) with tiny $1 spend; must not produce a phantom +12% jump.
    insertReq(80, { provider: 'claude', authIndex: 'c-1', model: 'claude-fable-5-2', effectiveModel: 'claude-fable-5-2', costUsd: 1 });
    // Step 4 (120..150): After a mid-window Fable reset credit (seven_day 90 -> 40, fable 82 -> 0), Opus spends $28 for +2% ($1,400/wk).
    insertReq(135, { provider: 'claude', authIndex: 'c-1', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', costUsd: 28 });

    const samples = [
      sample(0, { [claude.id]: { seven_day: 80, seven_day_fable: 80 } }, { [claude.id]: { seven_day: rw, seven_day_fable: rw } }),
      sample(30, { [claude.id]: { seven_day: 80, seven_day_fable: 81 } }, { [claude.id]: { seven_day: rw, seven_day_fable: rw } }),
      sample(60, { [claude.id]: { seven_day: 83, seven_day_fable: 81 } }, { [claude.id]: { seven_day: rw, seven_day_fable: rw } }),
      // Transient dip on seven_day_fable (-11%, same reset): ignored.
      sample(75, { [claude.id]: { seven_day: 83, seven_day_fable: 70 } }, { [claude.id]: { seven_day: rw, seven_day_fable: rw } }),
      sample(90, { [claude.id]: { seven_day: 83, seven_day_fable: 82 } }, { [claude.id]: { seven_day: rw, seven_day_fable: rw } }),
      // Real mid-window Fable reset credit (-43% seven_day, -82% fable, same reset): accepted as new baseline.
      sample(120, { [claude.id]: { seven_day: 40, seven_day_fable: 0 } }, { [claude.id]: { seven_day: rw, seven_day_fable: rw } }),
      sample(150, { [claude.id]: { seven_day: 42, seven_day_fable: 0 } }, { [claude.id]: { seven_day: rw, seven_day_fable: rw } }),
    ];

    const out = estimateQuotaWindows(db, { samples, credentials: [claude] });
    const opus = planReachForCombo(out, 'claude', 'claude-opus-5-5', new Map([['c-1', 63]]), null)!;
    const fable = planReachForCombo(out, 'claude', 'claude-fable-5-2', new Map([['c-1', 5]]), null);

    expect(opus.weekly?.usdPerFull).toBeCloseTo(1400);
    expect(opus.weekly?.intervals).toBe(2);
    // The 81 -> 70 -> 82 dip must NOT create a phantom +12% interval on seven_day_fable.
    expect(fable?.weekly?.usdPerFull).toBeCloseTo(400);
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

  it.each([
    { provider: 'claude', windowKey: 'seven_day', fableWeekly: false },
    { provider: 'claude', windowKey: 'seven_day', fableWeekly: true },
    { provider: 'codex', windowKey: 'secondary', fableWeekly: false },
  ])('recovers shared $provider quota across flat polls (Fable weekly: $fableWeekly)', ({ provider, windowKey, fableWeekly }) => {
    const cred: QuotaCredentialContext = {
      id: 'shared.json', authIndex: 'shared', provider, planLabel: null,
      windows: [{ key: windowKey, durationMs: WEEK_MS, scoped: false }],
    };
    const usdPerPoint = 2;
    const resets = { [cred.id]: { [windowKey]: BASE + WEEK_MS, seven_day_fable: BASE + WEEK_MS } };
    const model = provider === 'claude' ? 'claude-opus-5-5' : 'gpt-5.4';
    const requests = { provider, model, effectiveModel: model, authIndex: cred.authIndex };
    let minutes = 0, used = 0, fable = 0;
    const reading = () => {
      const obsAt = BASE + minutes * MIN;
      return sample(minutes, {
        [cred.id]: { [windowKey]: used, ...(fableWeekly ? { seven_day_fable: fable } : {}) },
      }, resets, {
        [cred.id]: { [windowKey]: obsAt, ...(fableWeekly ? { seven_day_fable: obsAt } : {}) },
      });
    };
    const samples = [reading()];
    const poll = (gain: number, costUsd: number, fableGain = 0) => {
      insertReq(minutes + 5, { ...requests, costUsd });
      minutes += 10;
      used += gain;
      fable += fableGain;
      samples.push(reading());
    };

    // Remote usage overlaps a small local request. On the coupled window Fable adds 2%.
    const remotePoll = () => poll(fableWeekly ? 10 : 8, 0.2, fableWeekly ? 4 : 0);
    const remotePollsPerSide = 4;
    for (let i = 0; i < remotePollsPerSide; i++) remotePoll();
    for (let tick = 0; tick < 12; tick++) {
      // Most local consumption happens before the next whole-percent tick is visible.
      poll(0, 1.9);
      poll(1, usdPerPoint - 1.9);
    }
    for (let i = 0; i < remotePollsPerSide; i++) remotePoll();

    const summaries = estimateQuotaWindows(db, { samples, credentials: [cred] });
    const reach = planReachForCombo(summaries, provider, model, new Map([[cred.authIndex, 25.6]]), null);
    const weekly = reach!.weekly!;
    expect(weekly.observedPercent).toBe(76);
    expect(weekly.observedUsd).toBeCloseTo(25.6);
    expect(weekly.unmatchedIntervals).toBe(0);
    // Changed-only fresh observations bound 12 ticks of $24 local spend within 1% (1.5% coupled) tick tolerance.
    expect(weekly.usdPerFull).toBeGreaterThan(fableWeekly ? 175 : 184);
    expect(weekly.usdPerFull).toBeLessThanOrEqual(200);
    expect(weekly.medianUsdPerFull).toBeCloseTo(weekly.usdPerFull);
    expect(weekly.iqr[1]).toBeGreaterThanOrEqual(weekly.medianUsdPerFull);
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
    { provider: 'codex', cred: { id: 'codex-obs.json', authIndex: 'cx-obs', provider: 'codex', planLabel: 'Pro', windows: [{ key: 'secondary', durationMs: WEEK_MS, scoped: false }] }, windowKey: 'secondary', model: 'gpt-5.4' },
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

  it('bounds shared Antigravity weekly Plan Reach and single-coalesced Codex intervals', () => {
    const rw = BASE + WEEK_MS;
    // Antigravity shared weekly: gains 8, 3, 3, 8 with local spend $1.80, $5.40, $5.40, $1.80 (true $180/100%).
    insertReq(2, { costUsd: 1.8 });
    insertReq(7, { costUsd: 5.4 });
    insertReq(12, { costUsd: 5.4 });
    insertReq(17, { costUsd: 1.8 });
    const agSamples = [
      sample(0, { [agCred.id]: { 'ag_summary:gemini-weekly': 10 } }, { [agCred.id]: { 'ag_summary:gemini-weekly': rw } }, { [agCred.id]: { 'ag_summary:gemini-weekly': BASE } }),
      sample(5, { [agCred.id]: { 'ag_summary:gemini-weekly': 18 } }, { [agCred.id]: { 'ag_summary:gemini-weekly': rw } }, { [agCred.id]: { 'ag_summary:gemini-weekly': BASE + 5 * MIN } }),
      sample(10, { [agCred.id]: { 'ag_summary:gemini-weekly': 21 } }, { [agCred.id]: { 'ag_summary:gemini-weekly': rw } }, { [agCred.id]: { 'ag_summary:gemini-weekly': BASE + 10 * MIN } }),
      sample(15, { [agCred.id]: { 'ag_summary:gemini-weekly': 24 } }, { [agCred.id]: { 'ag_summary:gemini-weekly': rw } }, { [agCred.id]: { 'ag_summary:gemini-weekly': BASE + 15 * MIN } }),
      sample(20, { [agCred.id]: { 'ag_summary:gemini-weekly': 32 } }, { [agCred.id]: { 'ag_summary:gemini-weekly': rw } }, { [agCred.id]: { 'ag_summary:gemini-weekly': BASE + 20 * MIN } }),
    ];
    const agOut = estimateQuotaWindows(db, { samples: agSamples, credentials: [agCred] });
    expect(agOut[0]!.estimate.usdPerFull).toBeGreaterThan(160);
    expect(agOut[0]!.estimate.usdPerFull).toBeLessThanOrEqual(180);

    // Single coalesced Codex interval (10, 10, 11, 18 with $1.80, $0.20, $0.10) still applies fresh-reading bound.
    const codex: QuotaCredentialContext = { id: 'codex-1.json', authIndex: 'cx-1', provider: 'codex', planLabel: 'Pro', windows: [{ key: 'secondary', durationMs: WEEK_MS, scoped: false }] };
    insertReq(2, { provider: 'codex', authIndex: 'cx-1', model: 'gpt-5.4', effectiveModel: 'gpt-5.4', costUsd: 1.8 });
    insertReq(7, { provider: 'codex', authIndex: 'cx-1', model: 'gpt-5.4', effectiveModel: 'gpt-5.4', costUsd: 0.2 });
    insertReq(12, { provider: 'codex', authIndex: 'cx-1', model: 'gpt-5.4', effectiveModel: 'gpt-5.4', costUsd: 0.1 });
    const cxSamples = [
      sample(0, { [codex.id]: { secondary: 10 } }, { [codex.id]: { secondary: rw } }, { [codex.id]: { secondary: BASE } }),
      sample(5, { [codex.id]: { secondary: 10 } }, { [codex.id]: { secondary: rw } }, { [codex.id]: { secondary: BASE + 5 * MIN } }),
      sample(10, { [codex.id]: { secondary: 11 } }, { [codex.id]: { secondary: rw } }, { [codex.id]: { secondary: BASE + 10 * MIN } }),
      sample(15, { [codex.id]: { secondary: 18 } }, { [codex.id]: { secondary: rw } }, { [codex.id]: { secondary: BASE + 15 * MIN } }),
    ];
    const cxOut = estimateQuotaWindows(db, { samples: cxSamples, credentials: [codex] });
    expect(cxOut[0]!.estimate.usdPerFull).toBeGreaterThanOrEqual(100);
    expect(cxOut[0]!.estimate.usdPerFull).toBeLessThanOrEqual(180);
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
