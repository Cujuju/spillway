import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyCounts, localHourStart } from '@shared/activityCounts';
import { MOBILE_INPUT_DEADLINE_MS } from '@shared/mobileCompanion';
import { normalizeSettings } from '@shared/settings';
import type { HistorySample, ObservedSpan, UsageSnapshot, WindowSummary } from '@shared/types';
import { account, FIVE_H, H, iso, NOW, WEEK, win } from '../renderer/src/lib/forecast.fixture';

const reads = vi.hoisted(() => ({
  bucketSnapshot: vi.fn(), planWindows: vi.fn(), buckets: vi.fn(),
}));
const state = vi.hoisted(() => ({
  usage: null as UsageSnapshot | null, samples: [] as HistorySample[], summaries: [] as WindowSummary[], observed: [] as ObservedSpan[],
  accounts: [] as { id: string }[], dashboard: {}, reset: () => {},
}));
vi.mock('./activityService', () => ({
  activityLog: { on: (_event: string, listener: () => void) => { state.reset = listener; }, call: (method: 'bucketSnapshot' | 'planWindows') => reads[method]() },
}));
vi.mock('./clickhouseService', () => ({ clickhouseActivityReader: { buckets: reads.buckets } }));
vi.mock('./ipcActivity', () => ({ quotaContext: () => ({ credentials: state.accounts, samples: [] }) }));
vi.mock('./historyStore', () => ({ history: { all: () => state.samples, summaries: () => state.summaries, observed: () => state.observed } }));
vi.mock('./usagePoller', () => ({ usage: { latest: () => state.usage } }));
vi.mock('./proxySupervisor', () => ({ proxy: { getStatus: () => ({ state: 'running' }) } }));
vi.mock('./settingsStore', () => ({ getSettings: () => normalizeSettings({ dashboard: state.dashboard }) }));
vi.mock('./mobileQuotaGraphs', { spy: true });

const stalled = new Promise<never>(() => {});
const bucket = {
  ...emptyCounts(), start: localHourStart(Date.now()), wholeDay: false, provider: 'claude',
  model: '', authIndex: null, client: null, requests: 1,
};
let mobileOverview: typeof import('./mobileData').mobileOverview;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  ({ mobileOverview } = await import('./mobileData'));
  reads.bucketSnapshot.mockResolvedValue({ held: [bucket], forecast: [], watermark: 0 });
  reads.planWindows.mockResolvedValue([]);
  reads.buckets.mockResolvedValue({ state: 'off' });
});

afterEach(() => { vi.useRealTimers(); });

it('returns local buckets at the deadline when pool estimates and older activity stall', async () => {
  reads.planWindows.mockReturnValue(stalled);
  reads.buckets.mockReturnValue(stalled);
  const snapshot = mobileOverview('7d');
  await vi.advanceTimersByTimeAsync(MOBILE_INPUT_DEADLINE_MS);
  await expect(snapshot).resolves.toMatchObject({
    delayed: { poolEstimates: { state: 'unavailable' }, olderActivity: { state: 'unavailable' } },
    olderActivity: 'unavailable', buckets: [bucket],
  });
});

it('omits the older activity delay when the last reading was off', async () => {
  await mobileOverview('7d');
  reads.buckets.mockReturnValue(stalled);
  const snapshot = mobileOverview('7d');
  await vi.advanceTimersByTimeAsync(MOBILE_INPUT_DEADLINE_MS);
  await expect(snapshot).resolves.toMatchObject({ olderActivity: 'off' });
  await expect(snapshot).resolves.not.toHaveProperty('delayed.olderActivity');
});

it.each([
  ['99723', { zipCode: '99723', coordinates: { latitude: 71.2644, longitude: -156.7537 } }],
  ['00000', { zipCode: '00000' }],
  ['', { zipCode: '' }],
])('sends the ZIP and only its Census point (%j)', async (zipCode, sent) => {
  const settings = vi.spyOn(await import('./settingsStore'), 'getSettings').mockReturnValue(normalizeSettings({ activity: { zipCode } }));
  try {
    const snapshot = await mobileOverview('7d');
    expect(Object.fromEntries(Object.entries(snapshot).filter(([key]) => key === 'zipCode' || key === 'coordinates'))).toEqual(sent);
  } finally { settings.mockRestore(); }
});

it('returns empty buckets at the deadline when local activity stalls', async () => {
  reads.bucketSnapshot.mockReturnValue(stalled);
  const snapshot = mobileOverview('7d');
  await vi.advanceTimersByTimeAsync(MOBILE_INPUT_DEADLINE_MS);
  await expect(snapshot).resolves.toMatchObject({ delayed: { activity: { state: 'unavailable' } }, buckets: [] });
});

it('omits delayed when all inputs are fast', async () => {
  await expect(mobileOverview('7d')).resolves.not.toHaveProperty('delayed');
});

describe('quota graphs between requests', () => {
  const MINUTE = 60_000;
  const START = NOW + H / 2;
  const RESETS_IN = MINUTE / 2;
  const older = { ...bucket, start: localHourStart(START) - H };
  const running = { ...bucket, start: localHourStart(START) };
  const usageAt = (used: number): UsageSnapshot => ({
    fetchedAt: iso(START), strategy: 'round-robin',
    credentials: [account('one', [win('five_hour', used, H / 2 + RESETS_IN, FIVE_H), win('seven_day', 40, 24 * H, WEEK)], { label: 'person@example.com' })],
  });
  let builds: () => number;
  const forecast = (...rows: (typeof bucket)[]) => reads.bucketSnapshot.mockImplementation(async () => structuredClone({ held: rows, forecast: rows, watermark: 0 }));

  beforeEach(async () => {
    vi.setSystemTime(START);
    Object.assign(state, { usage: usageAt(20), samples: [], summaries: [], observed: [], accounts: [], dashboard: {} });
    forecast(older, running);
    const { buildMobileQuotaGraphs } = await import('./mobileQuotaGraphs');
    vi.mocked(buildMobileQuotaGraphs).mockClear();
    builds = () => vi.mocked(buildMobileQuotaGraphs).mock.calls.length;
    await mobileOverview('7d');
    expect(builds()).toBe(1);
  });
  afterEach(() => { Object.assign(state, { usage: null, dashboard: {} }); });

  it('sends each window length, so the phone can judge pace', async () => {
    const { accounts } = await mobileOverview('7d');
    expect(accounts[0]!.windows.map((w) => w.durationMs)).toEqual([FIVE_H, WEEK]);
  });

  it('reuses them for other ranges and phones, whatever the running hour adds', async () => {
    const first = await mobileOverview('7d');
    vi.advanceTimersByTime(20_000);
    forecast(older, { ...running, requests: 9 });
    const second = await mobileOverview('24h');
    expect(builds()).toBe(1);
    expect(second.quotaGraphs).toEqual(first.quotaGraphs);
    expect(second.fetchedAt).toBe(START + 20_000);
  });

  it.each<[string, () => void]>([
    ['a new usage reading', () => { state.usage = usageAt(21); }],
    ['a stored sample', () => { state.samples = [...state.samples]; }],
    ['a window summary', () => { state.summaries = [...state.summaries]; }],
    ['an observed span', () => { state.observed = [...state.observed]; }],
    ['new pool estimates', () => { state.accounts = [{ id: 'two' }]; }],
    ['an earlier hour repriced', () => { forecast({ ...older, costUsd: older.costUsd + 1 }, running); }],
    ['the drain lookback', () => { state.dashboard = { drainLookbackHours: 48 }; }],
    ['the forecast length', () => { state.dashboard = { forecastHours: 48 }; }],
    ['the refresh interval', () => { state.dashboard = { refreshIntervalSeconds: 600 }; }],
    ['cleared activity', () => { state.reset(); }],
    ['a minute passing', () => { vi.advanceTimersByTime(MINUTE); }],
    ['the clock set back', () => { vi.setSystemTime(START - 1); }],
  ])('rebuilds them after %s', async (_change, change) => {
    change();
    await mobileOverview('7d');
    expect(builds()).toBe(2);
  });

  it('rebuilds them when a local hour starts', async () => {
    vi.setSystemTime(localHourStart(START) + H - 1);
    await mobileOverview('7d');
    expect(builds()).toBe(2);
    vi.advanceTimersByTime(1);
    await mobileOverview('7d');
    expect(builds()).toBe(3);
  });

  it('shows a window as full again once its reset passes, without a new reading', async () => {
    const remaining = async () => {
      const { quotaGraphs, providerQuotaPools } = await mobileOverview('7d');
      return [quotaGraphs!.pools[0]!.remaining, providerQuotaPools![0]!.columns[0]!.pool!.remaining];
    };
    expect(await remaining()).toEqual([80, 80]);
    vi.advanceTimersByTime(RESETS_IN);
    expect(await remaining()).toEqual([100, 100]);
  });

  it('masks labels as soon as emails are hidden', async () => {
    state.dashboard = { showEmails: true };
    const label = async () => (await mobileOverview('7d')).quotaGraphs!.accounts[0]!.label;
    expect(await label()).toBe('person@example.com');
    state.dashboard = { showEmails: false };
    expect(await label()).not.toContain('person');
  });
});
