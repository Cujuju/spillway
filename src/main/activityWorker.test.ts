import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ActivityBucket } from '@shared/types';
const state = vi.hoisted(() => ({ postMessage: vi.fn(), prune: vi.fn(), start: vi.fn<typeof import('./clientLogSync').startClientLogSync>(() => () => Promise.resolve()), exportReset: vi.fn(), exportError: vi.fn(), archivePruneBackground: vi.fn(() => Promise.resolve()), vacuumFreelist: vi.fn(() => Promise.resolve()), clickhouseCdcPrune: vi.fn(function* () {}), append: vi.fn(), together: vi.fn((work: () => unknown) => work()), revision: 0, buckets: [] as ActivityBucket[], watermark: 0 }));
vi.mock('node:worker_threads', () => ({ parentPort: Object.assign(new EventEmitter(), { postMessage: state.postMessage, close: vi.fn() }), workerData: { catalogPrices: {} } }));
vi.mock('./activityStore', () => ({ ActivityLog: class {
  prune = state.prune; archiveExportReset = state.exportReset; archiveExportStartupError = state.exportError;
  archivePruneBackground = state.archivePruneBackground; vacuumFreelist = state.vacuumFreelist;
  appendTogether = state.together; appendForStream = state.append; archiveObserve = vi.fn(); archiveExportDispose = vi.fn(); close = vi.fn();
  clickhouseCdcPrune = state.clickhouseCdcPrune;
  get revision() { return state.revision; }
  get lastAppendBuckets() { return state.buckets; }
  get lastAppendWatermark() { return state.watermark; }
} }));
vi.mock('./activityCompaction', () => ({ compactIfRequested: () => null }));
vi.mock('./clientLogSync', () => ({ startClientLogSync: state.start }));
vi.mock('./titleExport', () => ({ startTitleExport: () => ({ stop: vi.fn() }) }));
beforeEach(async () => {
  await new Promise((resolve) => setImmediate(resolve));
  const { parentPort } = await import('node:worker_threads');
  parentPort!.removeAllListeners();
  state.archivePruneBackground.mockClear();
  state.vacuumFreelist.mockClear();
  state.clickhouseCdcPrune.mockClear();
});
it('invalidates renderer after each initialization even when checkpointed scans change nothing', async () => {
  for (let boot = 0; boot < 2; boot++) {
    vi.resetModules();
    await import('./activityWorker');
    expect(state.postMessage).toHaveBeenCalledTimes(boot + 1);
    expect(state.postMessage).toHaveBeenLastCalledWith({ event: 'reset' });
    expect(state.exportReset).toHaveBeenCalledTimes(boot + 1);
  }
});

it('defers startup archive pruning and freelist vacuum until after reset', async () => {
  vi.resetModules();
  state.postMessage.mockClear();
  await import('./activityWorker');
  expect(state.postMessage).toHaveBeenCalledExactlyOnceWith({ event: 'reset' });
  expect(state.archivePruneBackground).not.toHaveBeenCalled();
  expect(state.vacuumFreelist).not.toHaveBeenCalled();
  await new Promise((resolve) => setImmediate(resolve));
  expect(state.archivePruneBackground).toHaveBeenCalledExactlyOnceWith(true);
  expect(state.vacuumFreelist).toHaveBeenCalledTimes(1);
});

it('skips deferred startup maintenance when closed before the first tick', async () => {
  vi.resetModules();
  await import('./activityWorker');
  const { parentPort } = await import('node:worker_threads');
  parentPort!.emit('message', { id: 1, method: 'close', args: [] });
  await new Promise((resolve) => setImmediate(resolve));
  expect(state.archivePruneBackground).not.toHaveBeenCalled();
  expect(state.vacuumFreelist).not.toHaveBeenCalled();
});

it('acknowledges writes immediately and publishes only the latest replacement per bucket until reset', async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.resetModules();
  await import('./activityWorker');
  const { parentPort } = await import('node:worker_threads');
  const append = async () => {
    state.postMessage.mockClear();
    parentPort!.emit('message', { id: 1, method: 'append', args: [{}] });
    await new Promise((resolve) => setImmediate(resolve));
  };
  const stored = { id: 10 };
  state.buckets = [{ start: 0, requests: 2 } as ActivityBucket];
  state.watermark = 42;
  state.append.mockReturnValue(stored);
  await append();
  expect(state.postMessage).toHaveBeenCalledExactlyOnceWith({ id: 1, value: stored });
  const other = { start: 0, requests: 1, reasoningEffort: 'high' } as ActivityBucket;
  const latest = { start: 0, requests: 3 } as ActivityBucket;
  state.buckets = [other];
  state.watermark++;
  await append();
  state.buckets = [latest];
  state.watermark++;
  await append();
  state.buckets = [];
  await append();
  expect(state.postMessage).toHaveBeenCalledExactlyOnceWith({ id: 1, value: stored });
  vi.advanceTimersToNextTimer();
  expect(state.postMessage).toHaveBeenLastCalledWith({ event: 'buckets', value: { watermark: 44, buckets: [latest, other] } });

  state.buckets = [latest];
  await append();
  state.append.mockImplementationOnce(() => { state.revision++; return stored; });
  state.buckets = [{ start: 0 } as ActivityBucket];
  await append();
  vi.runOnlyPendingTimers();
  expect(state.postMessage.mock.calls).toEqual([[{ id: 1, value: stored }], [{ event: 'reset' }]]);
});

it('sends one reset for a replayed batch that replaces client-log copies, and no buckets before it', async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.resetModules();
  await import('./activityWorker');
  const { parentPort } = await import('node:worker_threads');
  const send = async (id: number, method: string, args: unknown[]) => {
    parentPort!.emit('message', { id, method, args });
    await new Promise((resolve) => setImmediate(resolve));
  };
  const events = () => state.postMessage.mock.calls.map(([m]) => m.event).filter(Boolean);
  state.buckets = [{ start: 0, requests: 1 } as ActivityBucket];
  state.append.mockReset().mockImplementation((e: { replaces?: boolean }) => { if (e.replaces) state.revision++; return { id: 1 }; });
  state.postMessage.mockClear();
  await send(1, 'appendBatch', [Array.from({ length: 64 }, () => ({ replaces: true }))]);
  await send(2, 'append', [{}]);
  expect(events()).toEqual([]);
  vi.runOnlyPendingTimers();
  expect(events()).toEqual(['reset']);
  await send(3, 'append', [{}]);
  vi.runOnlyPendingTimers();
  expect(events()).toEqual(['reset', 'buckets']);
  await send(4, 'append', [{ replaces: true }]);
  await send(5, 'close', []);
  vi.runOnlyPendingTimers();
  expect(events()).toEqual(['reset', 'buckets']);
});

it('stores an append batch in order and ends it at the first failed append', async () => {
  vi.resetModules();
  await import('./activityWorker');
  const { parentPort } = await import('node:worker_threads');
  state.buckets = [];
  state.append.mockReset()
    .mockReturnValueOnce({ id: 1 })
    .mockImplementationOnce(() => { throw new Error('disk full'); })
    .mockReturnValue({ id: 3 });
  state.postMessage.mockClear();
  parentPort!.emit('message', { id: 7, method: 'appendBatch', args: [[{ requestId: 'a' }, { requestId: 'b' }, { requestId: 'c' }]] });
  await new Promise((resolve) => setImmediate(resolve));
  expect(state.append.mock.calls.map(([e]) => e.requestId)).toEqual(['a', 'b']);
  expect(state.postMessage).toHaveBeenCalledExactlyOnceWith({ id: 7, value: { stored: [{ id: 1 }], error: 'disk full' } });
});

it('announces a batch only once it commits, and nothing when the commit fails', async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { state.buckets = []; vi.useRealTimers(); });
  vi.resetModules();
  await import('./activityWorker');
  const { parentPort } = await import('node:worker_threads');
  state.append.mockReset().mockImplementation(() => { state.revision++; return { id: 1 }; });
  const send = async () => {
    state.postMessage.mockClear();
    parentPort!.emit('message', { id: 8, method: 'appendBatch', args: [[{ requestId: 'a' }]] });
    await new Promise((resolve) => setImmediate(resolve));
    vi.runOnlyPendingTimers();
  };
  state.together.mockImplementationOnce((work) => {
    const result = work();
    expect(state.postMessage).not.toHaveBeenCalled();
    return result;
  });
  await send();
  expect(state.postMessage).toHaveBeenCalledTimes(2);
  expect(state.postMessage).toHaveBeenCalledWith({ event: 'reset' });
  expect(state.postMessage).toHaveBeenCalledWith({ id: 8, value: { stored: [{ id: 1 }] } });
  state.together.mockImplementationOnce((work) => { work(); throw new Error('commit failed'); });
  await send();
  expect(state.postMessage).toHaveBeenCalledExactlyOnceWith({ id: 8, value: { stored: [], error: 'commit failed' } });
});

it('runs periodic archive retention and stops it on close', async () => {
  vi.useFakeTimers();
  try {
    vi.resetModules();
    await import('./activityWorker');
    const { parentPort } = await import('node:worker_threads');
    const hour = 60 * 60_000;
    await vi.advanceTimersByTimeAsync(hour);
    // Startup tick (forced) + first hourly tick (unforced).
    expect(state.archivePruneBackground.mock.calls).toEqual([[true], [false]]);
    expect(state.clickhouseCdcPrune).toHaveBeenCalledTimes(1);
    parentPort!.emit('message', { id: 1, method: 'close', args: [] });
    await vi.advanceTimersByTimeAsync(hour);
    expect(state.archivePruneBackground).toHaveBeenCalledTimes(2);
    expect(state.postMessage).toHaveBeenLastCalledWith({ id: 1, value: undefined });
  } finally { vi.useRealTimers(); }
});
it('continues worker initialization when portable export recovery unexpectedly fails', async () => {
  vi.resetModules(); state.postMessage.mockClear();
  state.exportReset.mockImplementationOnce(() => { throw new Error('export recovery unavailable'); });
  await import('./activityWorker');
  expect(state.exportError).toHaveBeenLastCalledWith(expect.stringContaining('export recovery unavailable'));
  expect(state.postMessage).toHaveBeenCalledWith({ event: 'reset' });
});
it('publishes client log changes without pruning again', async () => {
  vi.resetModules(); state.prune.mockClear(); state.start.mockClear();
  await import('./activityWorker');
  expect(state.prune).toHaveBeenCalledTimes(1);
  state.postMessage.mockClear();
  const [, changed] = state.start.mock.lastCall!;
  changed();
  expect(state.prune).toHaveBeenCalledTimes(1);
  expect(state.postMessage).toHaveBeenCalledExactlyOnceWith({ event: 'reset' });
});
