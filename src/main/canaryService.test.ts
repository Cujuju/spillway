import { afterEach, expect, it, vi } from 'vitest';
import { CANARY_PROBES } from '@shared/canary';
const state = vi.hoisted(() => ({
  settings: { canary: { enabled: true, intervalHours: 6, targets: [{ model: 'opus', effort: 'high' }] } },
  running: true, changes: [] as (() => void)[], status: [] as (() => void)[], save: vi.fn(async (..._args: unknown[]) => undefined), lastRunAt: null as string | null, anchorAt: null as string | null, ambiguous: false, snapshotReady: true,
}));
vi.mock('./settingsStore', () => ({ getSettings: () => state.settings, onSettingsChange: (f: () => void) => state.changes.push(f) }));
vi.mock('./proxySupervisor', () => ({ proxy: { isRunning: () => state.running, getStatus: () => ({ state: state.running ? 'running' : 'stopped', endpoint: 'http://localhost' }), on: (_event: string, f: () => void) => state.status.push(f) } }));
vi.mock('./proxyIdentity', () => ({ proxyIdentity: () => ({ clientApiKeys: ['test-local'] }) }));
vi.mock('./usagePoller', () => ({ usage: { latest: () => state.snapshotReady ? ({ credentials: [{ name: 'test', provider: 'claude' }] }) : null } }));
vi.mock('./managementClient', () => ({ management: { credentialModels: async () => [{ id: 'opus', ownedBy: 'anthropic' }, ...(state.ambiguous ? [{ id: 'unknown', ownedBy: 'anthropic' }, { id: 'unknown', ownedBy: 'openai' }] : [])] } }));
vi.mock('./activityService', () => ({ activityLog: { call: async (...args: unknown[]) => {
  if (args[0] === 'canaryLastRunAt') return state.lastRunAt;
  if (args[0] === 'canaryAnchor') return state.anchorAt;
  if (args[0] === 'setCanaryAnchor') { state.anchorAt = args[1] as string | null; return; }
  return state.save(...args);
} } }));
vi.mock('./canaryRunner', () => ({ runCanaryProbe: async () => ({ outcome: 'pass', error: null }) }));
import { CanaryService, canaryService, CANARY_SNAPSHOT_RETRY_MS } from './canaryService';
afterEach(() => { state.settings.canary.enabled = false; state.changes.forEach((f) => f()); state.anchorAt = null; vi.useRealTimers(); });
it('requires a proxy, schedules fixed intervals, serializes runs and stores every probe', async () => {
  vi.useFakeTimers(); state.running = false;
  expect(() => canaryService.runNow()).toThrow('Start the local proxy');
  state.running = true; await canaryService.attach();
  const due = canaryService.status().nextRunAt;
  expect(due).not.toBeNull();
  await vi.advanceTimersByTimeAsync(1000);
  expect(canaryService.status().nextRunAt).toBe(due);
  const first = canaryService.runNow();
  expect(first).toMatchObject({ running: true, callsPerRun: CANARY_PROBES.length });
  expect(canaryService.runNow().lastRunAt).toBe(first.lastRunAt);
  await vi.advanceTimersByTimeAsync(0);
  expect(state.save).toHaveBeenCalledTimes(CANARY_PROBES.length);
  expect(canaryService.status().running).toBe(false);
  await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
  expect(state.save).toHaveBeenCalledTimes(2 * CANARY_PROBES.length);
});

it('seeds scheduling from persisted history across restarts', async () => {
  vi.useFakeTimers();
  state.settings.canary.enabled = true;
  state.lastRunAt = new Date(Date.now() - 5 * 60 * 60_000).toISOString();
  const service = new CanaryService();
  await service.attach();
  expect(service.status().lastRunAt).toBe(state.lastRunAt);
  expect(Date.parse(service.status().nextRunAt!) - Date.now()).toBe(60 * 60_000);
  state.lastRunAt = null;
});
const HOUR = 60 * 60_000;
/** One app session: a fresh service that stops at the end, as closing the app would. */
async function session(hours: number): Promise<number> {
  const before = state.save.mock.calls.length, service = new CanaryService();
  state.changes.length = state.status.length = 0;
  await service.attach();
  await vi.advanceTimersByTimeAsync(hours * HOUR);
  const runs = (state.save.mock.calls.length - before) / CANARY_PROBES.length;
  if (runs) state.lastRunAt = service.status().lastRunAt;
  state.running = false; state.status.forEach((f) => f()); state.running = true;
  return runs;
}

it('runs the first probes in daily sessions shorter than the interval, then once per interval', async () => {
  vi.useFakeTimers(); state.save.mockClear();
  state.settings.canary = { ...state.settings.canary, enabled: true, intervalHours: 24 };
  const runs: number[] = [];
  try {
    for (let day = 0; day < 6; day++) { runs.push(await session(12)); await vi.advanceTimersByTimeAsync(12 * HOUR); }
    expect(runs).toEqual([0, 1, 1, 1, 1, 1]);
  } finally { state.settings.canary.intervalHours = 6; state.lastRunAt = null; }
});

it('keeps the first due time across settings changes and proxy events until probes are turned off', async () => {
  vi.useFakeTimers();
  state.settings.canary.enabled = true;
  const service = new CanaryService();
  await service.attach();
  const due = service.status().nextRunAt!;
  await vi.advanceTimersByTimeAsync(5 * HOUR);
  state.changes.forEach((f) => f()); state.status.forEach((f) => f());
  expect(service.status().nextRunAt).toBe(due);
  state.settings.canary.enabled = false; state.changes.forEach((f) => f());
  state.settings.canary.enabled = true; state.changes.forEach((f) => f());
  expect(Date.parse(service.status().nextRunAt!) - Date.now()).toBe(6 * HOUR);
});

it('does not start again on restart when the app closed before a result was saved', async () => {
  vi.useFakeTimers(); state.save.mockClear();
  state.settings.canary.enabled = true;
  state.anchorAt = new Date(Date.now() - 7 * HOUR).toISOString();
  expect(await session(1)).toBe(1);
  state.lastRunAt = null;
  expect(await session(1)).toBe(0);
});

it.each([false, true])('records unresolved targets as errors and continues (ambiguous: %s)', async (ambiguous) => {
  state.ambiguous = ambiguous;
  vi.useFakeTimers(); state.save.mockClear();
  state.settings.canary.targets = [{ model: 'unknown', effort: 'high' }, { model: 'opus', effort: 'high' }];
  const service = new CanaryService();
  service.runNow();
  await vi.advanceTimersByTimeAsync(0);
  const results = state.save.mock.calls.flatMap((args) => args[1] as { model?: string; outcome: string; error: string | null }[]);
  expect(results.filter((r) => r.outcome === 'error')).toHaveLength(CANARY_PROBES.length);
  expect(results.filter((r) => r.outcome === 'pass')).toHaveLength(CANARY_PROBES.length);
  expect(results[0]).toMatchObject({ model: 'unknown', error: 'Unknown or ambiguous provider for canary model unknown' });
  expect(service.status().running).toBe(false);
  state.settings.canary.targets = [{ model: 'opus', effort: 'high' }];
  state.ambiguous = false;
});

it('defers overdue startup runs until credentials arrive and rejects run-now meanwhile', async () => {
  vi.useFakeTimers(); state.save.mockClear();
  state.settings.canary.enabled = true;
  state.snapshotReady = false;
  state.lastRunAt = new Date(Date.now() - 7 * 60 * 60_000).toISOString();
  const service = new CanaryService();
  try {
    await service.attach();
    expect(() => service.runNow()).toThrow('Wait for a usage snapshot with credentials');
    await vi.advanceTimersByTimeAsync(0);
    expect(state.save).not.toHaveBeenCalled();
    expect(service.status().lastRunAt).toBe(state.lastRunAt);
    expect(Date.parse(service.status().nextRunAt!) - Date.now()).toBe(CANARY_SNAPSHOT_RETRY_MS);
    state.snapshotReady = true;
    await vi.advanceTimersByTimeAsync(CANARY_SNAPSHOT_RETRY_MS);
    expect(state.save).toHaveBeenCalledTimes(CANARY_PROBES.length);
    expect(service.status().lastRunAt).not.toBe(state.lastRunAt);
  } finally { state.snapshotReady = true; state.lastRunAt = null; }
});
