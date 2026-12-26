import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { ACTIVITY_QUEUE_CAP, ACTIVITY_RESTART_BACKOFF_MS, ActivityRpc, type RpcPort } from './activityRpc';
import type { ActivityEvent } from '@shared/types';
import type { Request } from './activityProtocol';
import { ActivityRouter } from './activityRouter';

class MockPort extends EventEmitter implements RpcPort {
  sent: Request[] = [];
  terminated = false;
  postMessage(request: Request): void { this.sent.push(request); }
  reply(value?: unknown, error?: string): void { this.emit('message', { id: this.sent.at(-1)!.id, value, error }); }
  terminate(): void { this.terminated = true; }
}

function createHarness() {
  const writerPort = new MockPort();
  const namesPort = new MockPort();
  const readerPorts: MockPort[] = [];
  const writer = new ActivityRpc(() => writerPort);
  const names = new ActivityRpc(() => namesPort);
  const router = new ActivityRouter(writer, () => {
    const port = new MockPort();
    readerPorts.push(port);
    return new ActivityRpc(() => port);
  }, names);
  return { router, writerPort, namesPort, readerPorts };
}

vi.mock('./activityWorker?modulePath', () => ({ default: 'writer' }));
vi.mock('./activityReadWorker?modulePath', () => ({ default: 'reader' }));
vi.mock('./activityRepriceWorker?modulePath', () => ({ default: 'reprice' }));
vi.mock('./conversationNamesWorker?modulePath', () => ({ default: 'names' }));
vi.mock('./paths', () => ({ appPaths: { activityDb: 'activity.db' }, activityStorage: () => ({ verifyActive() {} }) }));
vi.mock('./settingsStore', () => ({ getSecrets: () => ({}), getSettings: () => ({ activity: {} }), writeFileAtomic: vi.fn() }));
vi.mock('electron', () => ({ net: {} }));

it('fails compaction and stops polling when the writer exits during the copy', async () => {
  const ports: MockPort[] = [];
  vi.doMock('node:worker_threads', () => ({ Worker: class extends MockPort {
    constructor() { super(); ports.push(this); }
  } }));
  const { activityLog, activityCompactionState } = await import('./activityService');
  const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    activityLog.start();
    const writer = ports[0]!;
    const total = 1024;
    const exitCode = 1;
    writer.emit('message', { event: 'compaction', value: { state: 'compacting', done: 0, total } });
    expect(activityCompactionState().state).toBe('compacting');
    const publish = vi.fn();
    activityLog.once('compaction-state', publish);
    writer.emit('exit', exitCode);
    vi.advanceTimersByTime(ACTIVITY_RESTART_BACKOFF_MS);
    expect(activityCompactionState()).toMatchObject({ state: 'failed', message: expect.stringContaining(`exit ${exitCode}`) });
    expect(publish).toHaveBeenCalledExactlyOnceWith(activityCompactionState());
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    activityLog.cancel();
    vi.useRealTimers();
    logError.mockRestore();
    vi.doUnmock('node:worker_threads');
  }
});

it('keeps a compaction running when queued events overflow meanwhile', async () => {
  const ports: MockPort[] = [];
  vi.resetModules();
  vi.doMock('node:worker_threads', () => ({ Worker: class extends MockPort {
    constructor() { super(); ports.push(this); }
  } }));
  const { activityLog, activityCompactionState, activityImportState } = await import('./activityService');
  const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    activityLog.start();
    ports[0]!.emit('message', { event: 'compaction', value: { state: 'compacting', done: 0, total: 1024 } });
    const appends = Array.from({ length: ACTIVITY_QUEUE_CAP + 1 }, () => activityLog.call('append', {} as ActivityEvent).catch((e: Error) => e.message));
    expect(await appends[0]).toBe('Activity queue overflow');
    expect(activityCompactionState().state).toBe('compacting');
    expect(activityImportState().error).toContain('1 unacknowledged events dropped');
  } finally {
    activityLog.cancel();
    vi.useRealTimers();
    logError.mockRestore();
    vi.doUnmock('node:worker_threads');
  }
});

describe('ActivityRouter', () => {
  it('lets Plans read during Compare, never ahead of pending configuration, then returns to the warm writer', async () => {
    const { router, writerPort, readerPorts } = createHarness();
    router.start();
    writerPort.emit('message', { event: 'reset' });
    const reader = readerPorts[0]!;
    const compare = router.call('compare', {} as never);
    const status = router.call('clickhouseStatus');
    expect(reader.sent.at(-1)?.method).toBe('clickhouseStatus');
    reader.reply({});
    await status;
    const readPlans = () => router.call('planMeasurements', { samples: [], credentials: [] }, {}, { state: 'off' });
    const concurrent = readPlans();
    expect(reader.sent.at(-1)?.method).toBe('planMeasurements');
    reader.reply({});
    await concurrent;
    const configure = router.call('clickhouseConfigure', {} as never);
    const ordered = router.call('clickhouseStatus');
    expect(reader.sent).toHaveLength(2);
    writerPort.reply(null);
    await compare;
    expect(writerPort.sent.at(-1)?.method).toBe('clickhouseConfigure');
    writerPort.reply();
    await configure;
    expect(writerPort.sent.at(-1)?.method).toBe('clickhouseStatus');
    writerPort.reply({});
    await ordered;
    const warm = readPlans();
    expect(writerPort.sent.at(-1)?.method).toBe('planMeasurements');
    writerPort.reply({});
    await warm;
    router.cancel();
  });

  it('routes names to the names worker, reads to the reader after reset, and writes to the writer', async () => {
    const { router, writerPort, namesPort, readerPorts } = createHarness();
    router.start();

    // Before the writer emits its first reset, reads go to the writer so the DB schema exists first.
    const beforeReset = router.call('days');
    expect(writerPort.sent.at(-1)?.method).toBe('days');
    expect(readerPorts).toHaveLength(0);
    writerPort.reply(['2026-11-23']);
    expect(await beforeReset).toEqual(['2026-11-23']);

    // Names always route to the dedicated names worker.
    const namesCall = router.call('names', ['agy:conv-1']);
    expect(namesPort.sent.at(-1)?.method).toBe('names');
    namesPort.reply({ 'agy:conv-1': 'Antigravity support' });
    expect(await namesCall).toEqual({ 'agy:conv-1': 'Antigravity support' });

    // Once writer emits reset, the WAL reader starts and handles pure read methods.
    writerPort.emit('message', { event: 'reset' });
    expect(readerPorts).toHaveLength(1);
    const readCall = router.call('daySummaries');
    expect(readerPorts[0]!.sent.at(-1)?.method).toBe('daySummaries');
    readerPorts[0]!.reply([]);
    expect(await readCall).toEqual([]);

    // Writer-only methods (including methods that prune/open ArchiveStore) stay on the writer.
    const evalCall = router.call('evalList');
    expect(writerPort.sent.at(-1)?.method).toBe('evalList');
    writerPort.reply([]);
    expect(await evalCall).toEqual([]);

    const closing = router.close();
    readerPorts[0]!.reply();
    namesPort.reply();
    writerPort.reply();
    await closing;
  });

  it('closes the reader around clear and starts a fresh reader afterward', async () => {
    const { router, writerPort, namesPort, readerPorts } = createHarness();
    router.start();
    writerPort.emit('message', { event: 'reset' });
    expect(readerPorts).toHaveLength(1);

    const clearing = router.call('clear');
    expect(readerPorts[0]!.sent.at(-1)?.method).toBe('close');
    readerPorts[0]!.reply();
    await new Promise((r) => setImmediate(r));
    expect(writerPort.sent.at(-1)?.method).toBe('clear');
    // Reads arriving while clear is running fall back to the writer instead of the closed reader.
    const duringClear = router.call('days');
    writerPort.reply();
    await clearing;
    expect(writerPort.sent.at(-1)?.method).toBe('days');
    writerPort.reply([]);
    expect(await duringClear).toEqual([]);

    // Fresh reader is spawned after clear finishes.
    expect(readerPorts).toHaveLength(2);
    const afterClear = router.call('days');
    expect(readerPorts[1]!.sent.at(-1)?.method).toBe('days');
    readerPorts[1]!.reply([]);
    expect(await afterClear).toEqual([]);

    const closing = router.close();
    readerPorts[1]!.reply();
    namesPort.reply();
    writerPort.reply();
    await closing;
  });

  it('routes trace and capture-storage reads to the WAL reader, keeps archive status on the writer, and forwards bucket deltas', async () => {
    const { router, writerPort, readerPorts } = createHarness();
    router.start();
    writerPort.emit('message', { event: 'reset' });
    const reader = readerPorts[0]!;
    const query = { from: '2026-11-23T00:00:00Z', to: '2026-11-24T00:00:00Z', sort: 'cost' as const };
    const nodes = router.call('traceQuery', query);
    expect(reader.sent.at(-1)?.method).toBe('traceQuery');
    reader.reply([]);
    await nodes;
    const attempts = router.call('traceAttempts', { ...query, nodeId: 'session:claude:main' });
    expect(reader.sent.at(-1)?.method).toBe('traceAttempts');
    reader.reply([]);
    await attempts;
    const status = router.call('archiveStatus');
    expect(writerPort.sent.at(-1)?.method).toBe('archiveStatus');
    writerPort.reply({});
    await status;
    const storage = router.call('archiveStorage');
    expect(reader.sent.at(-1)?.method).toBe('archiveStorage');
    reader.reply({});
    await storage;

    const buckets = vi.fn();
    router.on('buckets', buckets);
    const delta = { watermark: 1, buckets: [] };
    writerPort.emit('message', { event: 'buckets', value: delta });
    expect(buckets).toHaveBeenCalledExactlyOnceWith(delta);
    router.cancel();
  });
});
