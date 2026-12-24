import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { emptyCounts, localHourStart } from '@shared/activityCounts';
import { MOBILE_INPUT_DEADLINE_MS } from '@shared/mobileCompanion';
import { normalizeSettings } from '@shared/settings';

const reads = vi.hoisted(() => ({
  bucketSnapshot: vi.fn(), planWindows: vi.fn(), buckets: vi.fn(),
}));
vi.mock('./activityService', () => ({
  activityLog: { on: vi.fn(), call: (method: 'bucketSnapshot' | 'planWindows') => reads[method]() },
}));
vi.mock('./clickhouseService', () => ({ clickhouseActivityReader: { buckets: reads.buckets } }));
vi.mock('./ipcActivity', () => ({ quotaContext: () => ({ credentials: [], samples: [] }) }));
vi.mock('./historyStore', () => ({ history: { all: () => [], summaries: () => [], observed: () => [] } }));
vi.mock('./usagePoller', () => ({ usage: { latest: () => null } }));
vi.mock('./proxySupervisor', () => ({ proxy: { getStatus: () => ({ state: 'running' }) } }));
vi.mock('./settingsStore', () => ({ getSettings: () => normalizeSettings({}) }));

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
