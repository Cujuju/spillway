import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ readers: [] as { cancel: ReturnType<typeof vi.fn> }[], fetch: vi.fn(), emit: vi.fn(), plan: vi.fn() }));
vi.mock('./clickhouseService', () => ({ credentialsFor: () => undefined }));
vi.mock('./activityService', () => ({
  activityLog: { call: async (method: string) => (method === 'clickhouseStatus' ? { config: { enabled: true } } : { sourceId: 'local' }), emit: mock.emit },
  makeReaderRpc: () => {
    const reader = Object.assign(new EventEmitter(), { cancel: vi.fn(), start: vi.fn(), close: async () => undefined, call: async (method: string, id: number) => {
      if (method === 'thinkingTestPrepare') return mock.plan(id, reader);
      if (method === 'historyTestPrepare') return mock.plan(id, reader);
      if (method === 'historyMerge') return ok;
      mock.fetch().then(() => ({}), (e: Error) => ({ error: e.message })).then((value: object) => reader.emit('history-fetched', value));
    } });
    mock.readers.push(reader);
    return reader;
  },
}));
const { stopHistory, syncHistory, prepareThinkingTest } = await import('./historyService');
const MINUTE = 60_000;
const ok = { changed: false, buckets: [] };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { stopHistory(); mock.readers.length = 0; vi.resetAllMocks(); vi.useRealTimers(); });

it('lets a first fill run past the idle limit, then idles from its end', async () => {
  mock.fetch.mockImplementationOnce(() => new Promise((resolve) => { setTimeout(() => resolve(undefined), 11 * MINUTE); }));
  const sync = syncHistory({}, []);
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect(mock.readers[0]!.cancel).not.toHaveBeenCalled();
  expect(syncHistory({}, [])).toBe(sync);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(await sync).toMatchObject({ state: 'ok' });
  await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
  expect(mock.readers[0]!.cancel).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(mock.readers[0]!.cancel).toHaveBeenCalledOnce();
});

it('keeps the merged reader after a failed poll and shows local data until the next one', async () => {
  mock.fetch.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('HTTP 503')).mockResolvedValueOnce(undefined);
  expect(await syncHistory({}, [])).toMatchObject({ state: 'ok' });
  expect(await syncHistory({}, [])).toMatchObject({ state: 'unavailable' });
  expect(mock.emit).toHaveBeenCalledTimes(2);
  expect(await syncHistory({}, [])).toMatchObject({ state: 'ok' });
  expect(mock.emit).toHaveBeenCalledTimes(3);
  expect(mock.readers).toHaveLength(1);
  expect(mock.readers[0]!.cancel).not.toHaveBeenCalled();
});

it('routes concurrent plan replies by ID and cancels pending plans on destination changes', async () => {
  mock.fetch.mockResolvedValue(undefined);
  await syncHistory({}, []);
  const req = {} as Parameters<typeof prepareThinkingTest>[0];
  const a = prepareThinkingTest(req), b = prepareThinkingTest(req);
  const [[first, reader], [second]] = mock.plan.mock.calls as [[number, EventEmitter], [number, EventEmitter]];
  reader.emit('test-prepared', { id: second, prepared: { samples: [] } });
  reader.emit('test-prepared', { id: first, error: 'canceled' });
  await expect(a).rejects.toThrow('canceled');
  await expect(b).resolves.toEqual({ samples: [] });
  expect(reader.listenerCount('test-prepared')).toBe(0);
  const pending = prepareThinkingTest(req);
  stopHistory();
  await expect(pending).rejects.toThrow();
  expect(reader.listenerCount('test-prepared')).toBe(0);
});

it('keeps transcript scans local and quietly supersedes a pending draw', async () => {
  mock.fetch.mockResolvedValue(undefined);
  await syncHistory({}, []);
  const req = { source: 'claude-code' } as Parameters<typeof prepareThinkingTest>[0];
  mock.plan.mockRejectedValueOnce(new Error('Activity worker closed')).mockResolvedValueOnce({ samples: ['latest'] });
  const outdated = prepareThinkingTest(req);
  const latest = prepareThinkingTest(req);
  await expect(outdated).resolves.toBeNull();
  await expect(latest).resolves.toEqual({ samples: ['latest'] });
  expect(mock.readers[0]!.cancel).not.toHaveBeenCalled();
  expect(mock.readers[1]!.cancel).toHaveBeenCalledOnce();
});
