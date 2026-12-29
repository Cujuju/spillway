import { describe, expect, it, vi } from 'vitest';
import type { HistorySample, UsageSnapshot } from '@shared/types';
import { earlyResetFor } from '@shared/usageWindows';

vi.mock('./paths', () => ({ activityStorage: () => ({ verifyActive: vi.fn() }),
  appPaths: { historyFile: 'unused', windowSummariesFile: 'unused-summaries', observedSpansFile: 'unused-spans' } }));
/** A 60 s refresh; stored samples are 5 min apart, so readings within 10 min count as watching. */
vi.mock('./settingsStore', () => ({ writeFileAtomic: () => undefined, getSettings: () => ({ dashboard: { refreshIntervalSeconds: 60 } }) }));

const { appendSample, history, toSample } = await import('./historyStore');

const sample = (at: string, used: number, reset?: string) => ({
  at, used: { a: { seven_day: used } }, resets: reset ? { a: { seven_day: Date.parse(reset) } } : undefined,
});
const times = (s: { at: string }[]) => s.map((x) => x.at.slice(11, 16));

/** A one-account snapshot; `used` null means the proxy has not looked the account up yet. */
const snapshot = (fetchedAt: string, used: number | null, resetsAt: string | null): UsageSnapshot => ({
  fetchedAt, strategy: 'round-robin',
  credentials: [{
    id: 'a', name: 'a', authIndex: 'a', provider: 'claude', label: 'a', note: null, email: null,
    lastUsedAt: null, disabled: false, canRefresh: true, status: 'ready', statusMessage: null, priority: 0,
    cooldownUntil: null, observedAt: null, nextPick: false, preferred: false, weight: 1, plan: null, resetCredits: null,
    windows: [{ key: 'seven_day', label: 'Weekly', usedPercent: used, resetsAt, status: 'allowed', durationMs: null, scoped: false, resetCadence: 'fixed' }],
  }],
});

describe('history.add', () => {
  it('keeps the last window after 24 days away, even when the first poll back lacks its usage', () => {
    history.clear();
    try {
      history.add(snapshot('2026-10-01T16:55:00Z', 100, '2026-10-01T17:00:00Z'));
      history.add(snapshot('2026-10-25T17:00:00Z', null, null));
      history.add(snapshot('2026-10-25T17:05:00Z', 2, '2026-11-01T17:00:00Z'));
      expect(history.summaries().map((s) => [s.resetAt, s.peak, s.exhaustedAt])).toEqual([
        [Date.parse('2026-10-01T17:00:00Z'), 100, Date.parse('2026-10-01T16:55:00Z')],
        [Date.parse('2026-11-01T17:00:00Z'), 2, null],
      ]);
      expect(history.all().map((s) => s.at)).toEqual(['2026-10-25T17:00:00Z', '2026-10-25T17:05:00Z']);
      // The poll without usage read nothing, so the time away stays unobserved.
      expect(history.observed().map((s) => [s.from, s.to])).toEqual([
        [Date.parse('2026-10-01T16:55:00Z'), Date.parse('2026-10-01T16:55:00Z')],
        [Date.parse('2026-10-25T17:05:00Z'), Date.parse('2026-10-25T17:05:00Z')],
      ]);
    } finally {
      history.clear();
    }
  });
});

describe('history.summaries', () => {
  it('backfills from stored samples when no summaries file exists yet', async () => {
    const stored = [sample('2026-10-25T16:50:00Z', 60, '2026-10-25T17:00:00Z'), sample('2026-10-25T17:05:00Z', 3, '2026-11-01T17:00:00Z')];
    vi.resetModules();
    vi.doMock('node:fs', () => ({ existsSync: (p: string) => p === 'unused', readFileSync: () => JSON.stringify(stored) }));
    try {
      const { history: fresh } = await import('./historyStore');
      expect(fresh.summaries().map((s) => [s.resetAt, s.peak])).toEqual([
        [Date.parse('2026-10-25T17:00:00Z'), 60],
        [Date.parse('2026-11-01T17:00:00Z'), 3],
      ]);
      // Stored samples 15 min apart are over the 10 min gap: two spans.
      expect(fresh.observed().map((s) => s.from)).toEqual([Date.parse('2026-10-25T16:50:00Z'), Date.parse('2026-10-25T17:05:00Z')]);
    } finally {
      vi.doUnmock('node:fs');
    }
  });
});

describe('appendSample', () => {
  it('replaces the newest point while it is within the spacing of the one before', () => {
    const two = [sample('2026-10-25T00:00:00Z', 10), sample('2026-10-25T00:01:00Z', 11)];
    expect(times(appendSample(two, sample('2026-10-25T00:02:00Z', 12)))).toEqual(['00:00', '00:02']);
  });

  it('appends once the newest point is a spacing past the one before', () => {
    const two = [sample('2026-10-25T00:00:00Z', 10), sample('2026-10-25T00:05:00Z', 11)];
    expect(times(appendSample(two, sample('2026-10-25T00:06:00Z', 12)))).toEqual(['00:00', '00:05', '00:06']);
  });

  it('keeps the last point before a reset', () => {
    const two = [sample('2026-10-25T00:00:00Z', 80, '2026-10-25T00:02:00Z'), sample('2026-10-25T00:01:00Z', 90, '2026-10-25T00:02:00Z')];
    expect(times(appendSample(two, sample('2026-10-25T00:03:00Z', 1)))).toEqual(['00:00', '00:01', '00:03']);
  });

  it('preserves a post-reset 0% valley sample even when usage resumes within the spacing window', () => {
    const reset = '2026-11-01T00:00:00Z';
    const afterReset = appendSample(
      [sample('2026-10-25T00:00:00Z', 3, reset)],
      sample('2026-10-25T00:01:00Z', 0, reset),
    );
    const afterResume = appendSample(afterReset, sample('2026-10-25T00:02:00Z', 2, reset));
    expect(times(afterResume)).toEqual(['00:00', '00:01', '00:02']);
    expect(afterResume.map((s) => s.used.a?.seven_day)).toEqual([3, 0, 2]);
  });

  it('keeps fresher observedAt readings when 1-minute compaction encounters a stale regression', () => {
    const reset = '2026-11-01T00:00:00Z';
    const base = { ...sample('2026-10-25T10:00:00Z', 50, reset), observed: { a: { seven_day: Date.parse('2026-10-25T10:00:00Z') } } };
    const mid = { ...sample('2026-10-25T10:01:00Z', 50, reset), observed: { a: { seven_day: Date.parse('2026-10-25T10:01:00Z') } } };
    const stale = { ...sample('2026-10-25T10:02:00Z', 100, reset), observed: { a: { seven_day: Date.parse('2026-10-25T09:50:00Z') } } };
    const out = appendSample([base, mid], stale);
    expect(out.at(-1)?.used.a?.seven_day).toBe(50);
    expect(out.at(-1)?.observed?.a?.seven_day).toBe(Date.parse('2026-10-25T10:01:00Z'));
  });

  it('preserves the first qualifying rebound across compaction so rejected dips cannot resurface', () => {
    const reset = '2026-11-01T00:00:00Z';
    let samples: HistorySample[] = [sample('2026-10-25T10:00:00Z', 81, reset)];
    for (const [at, used] of [
      ['2026-10-25T10:05:00Z', 70],
      ['2026-10-25T10:10:00Z', 71],
      ['2026-10-25T10:15:00Z', 71],
      ['2026-10-25T10:20:00Z', 71],
      ['2026-10-25T10:25:00Z', 71],
      ['2026-10-25T10:30:00Z', 71],
      ['2026-10-25T10:31:00Z', 71],
      ['2026-10-25T10:34:00Z', 82],
      ['2026-10-25T10:36:00Z', 82],
    ] as const) {
      samples = appendSample(samples, sample(at, used, reset));
    }
    expect(samples.some((s) => s.at === '2026-10-25T10:34:00Z' && s.used.a?.seven_day === 82)).toBe(true);
    const t = Date.parse('2026-10-25T10:36:00Z');
    expect(earlyResetFor(samples, 'a', 'seven_day', reset, t, t, 82)).toBeNull();
  });

  it('preserves first rebound across compaction even when a missing sample let a stale reading land before the dip', () => {
    history.clear();
    try {
      const reset = '2026-11-01T00:00:00Z';
      const mk = (fetchedAt: string, used: number | null, resetsAt: string | null, observedAt?: string): UsageSnapshot => {
        const snap = snapshot(fetchedAt, used, resetsAt);
        if (observedAt) snap.credentials[0]!.windows[0]!.observedAt = observedAt;
        return snap;
      };
      history.add(mk('2026-10-25T10:00:00Z', 81, reset, '2026-10-25T10:00:00Z'));
      history.add(mk('2026-10-25T10:01:00Z', null, null));
      history.add(mk('2026-10-25T10:03:00Z', 71, reset, '2026-10-25T09:59:00Z'));
      for (const [at, used] of [
        ['2026-10-25T10:05:00Z', 70],
        ['2026-10-25T10:10:00Z', 71],
        ['2026-10-25T10:15:00Z', 71],
        ['2026-10-25T10:20:00Z', 71],
        ['2026-10-25T10:25:00Z', 71],
        ['2026-10-25T10:30:00Z', 71],
        ['2026-10-25T10:31:00Z', 71],
        ['2026-10-25T10:34:00Z', 82],
        ['2026-10-25T10:36:00Z', 82],
      ] as const) {
        history.add(mk(at, used, reset, at));
      }
      const all = history.all();
      expect(all.some((s) => s.at === '2026-10-25T10:34:00Z' && s.used.a?.seven_day === 82)).toBe(true);
      const t = Date.parse('2026-10-25T10:36:00Z');
      expect(earlyResetFor(all, 'a', 'seven_day', reset, t, t, 82, t)).toBeNull();
    } finally {
      history.clear();
    }
  });

  it('preserves the previous plan when stale observations carry forward usage across a plan upgrade', () => {
    history.clear();
    try {
      const reset = '2026-11-01T17:00:00Z';
      const mk = (fetchedAt: string, used: number, observedAt: string, tier: string, multiplier: number): UsageSnapshot => {
        const snap = snapshot(fetchedAt, used, reset);
        snap.credentials[0]!.plan = { tier, multiplier, label: tier };
        snap.credentials[0]!.windows[0]!.observedAt = observedAt;
        return snap;
      };
      history.add(mk('2026-10-25T10:00:00Z', 85, '2026-10-25T10:00:00Z', 'pro', 1));
      history.add(mk('2026-10-25T10:01:00Z', 10, '2026-10-25T09:50:00Z', 'max', 5));
      history.add(mk('2026-10-25T10:02:00Z', 11, '2026-10-25T10:02:00Z', 'max', 5));
      expect(history.summaries()).toHaveLength(1);
      const t = Date.parse('2026-10-25T10:02:00Z');
      expect(earlyResetFor(history.all(), 'a', 'seven_day', reset, t, t, 11, t, 'max:5')).toBeNull();
    } finally {
      history.clear();
    }
  });

  it('trims past retention', () => {
    const old = sample('2026-10-01T00:00:00Z', 5);
    const recent = sample('2026-10-24T00:00:00Z', 6);
    const out = appendSample([old, recent], sample('2026-10-25T00:00:00Z', 7));
    expect(out.map((s) => s.at)).toEqual(['2026-10-24T00:00:00Z', '2026-10-25T00:00:00Z']);
  });
});

describe('toSample', () => {
  it('records per-window observation timestamps and avoids sharing credential timestamps on merged-window providers', () => {
    const claude = snapshot('2026-10-25T17:05:00Z', 25, '2026-11-01T17:00:00Z');
    claude.credentials[0]!.observedAt = '2026-10-25T17:05:00Z';
    expect(toSample(claude).observed).toBeUndefined();

    claude.credentials[0]!.windows[0]!.observedAt = '2026-10-25T17:02:30Z';
    expect(toSample(claude).observed).toEqual({ a: { seven_day: Date.parse('2026-10-25T17:02:30Z') } });

    const ag = snapshot('2026-10-25T17:05:00Z', 25, '2026-11-01T17:00:00Z');
    ag.credentials[0]!.provider = 'antigravity';
    ag.credentials[0]!.observedAt = '2026-10-25T17:02:30Z';
    expect(toSample(ag).observed).toEqual({ a: { seven_day: Date.parse('2026-10-25T17:02:30Z') } });
  });
});
