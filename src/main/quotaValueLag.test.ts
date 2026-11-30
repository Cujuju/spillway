import { describe, expect, it } from 'vitest';
import { MONTH_FROM_WEEK, WEEK_MS } from '@shared/quotaValue';
import { estimateQuotaWindows, planReachForCombo, type QuotaCredentialContext } from './quotaValue';
import { db, BASE, MIN, insertReq, sample, agCred, claudeCred } from './quotaValue.fixture';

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
});
