import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { localDay } from '@shared/activityCounts';
import { ActivityRpc, type RpcPort } from './activityRpc';
import { ActivityLog } from './activityStore';
import type { HistorySource } from './clickhouseHistory';
import { config, server, setup } from './clickhouse.fixture';
import { parseActivityEvent } from './sse';

const mocks = vi.hoisted(() => ({ port: undefined as unknown, workerData: undefined as unknown, makeReaderRpc: vi.fn(), activityLog: { call: vi.fn(), emit: vi.fn() } }));
vi.mock('node:worker_threads', () => ({ get parentPort() { return mocks.port; }, get workerData() { return mocks.workerData; } }));
vi.mock('./activityService', () => ({ activityLog: mocks.activityLog, makeReaderRpc: mocks.makeReaderRpc }));
vi.mock('./clickhouseService', () => ({ credentialsFor: () => undefined }));
const { activityRead, stopHistory, syncHistory } = await import('./historyService');

const at = new Date(Date.now() - 60_000).toISOString();
const event = (id: string) => ({ at, request_id: id, model: 'gpt-6.1-sol', provider: 'codex', input_tokens: 100, output_tokens: 20 });
/** Importing the worker module can take seconds on a busy machine. */
const LOADED = { timeout: 20_000 };
let local: ActivityLog;
const closings: Promise<void>[] = [];
afterEach(async () => { stopHistory(); await Promise.all(closings.splice(0)); local.close(); });

/** The real reader worker module on an in-process port. */
async function start() {
  const { file, dir } = setup(), fake = await server();
  const options = { activityDb: file, legacyActivityDir: dir + '/legacy', databaseKey: 'ab'.repeat(32), retentionDays: 7 };
  local = new ActivityLog(options);
  local.append(parseActivityEvent(JSON.stringify(event('here')))!);
  const add = (id: string, seq: number) => fake.addRows([{ kind: 'request', seq, source_id: 'other', record_key: id, record_json: JSON.stringify(parseActivityEvent(JSON.stringify(event(id)))), at }]);
  mocks.activityLog.call.mockImplementation(async (method: string) => method === 'clickhouseStatus' ? { config: { ...config, endpoint: fake.endpoint } }
    : method === 'activityOlderBoundaries' ? local.activityOlderBoundaries() : 'local');
  mocks.makeReaderRpc.mockImplementation((history: HistorySource) => new ActivityRpc(() => {
    let closed!: () => void;
    const closing = new Promise<void>((resolve) => { closed = resolve; });
    const worker = Object.assign(new EventEmitter(), { postMessage: (m: unknown) => queueMicrotask(() => outer.emit('message', m)), close: closed });
    const postMessage = (m: unknown) => void loaded.then(() => worker.emit('message', m));
    // Ending a real thread closes its database, and Windows can't delete an open one.
    const outer: RpcPort = Object.assign(new EventEmitter(), { postMessage, terminate() { closings.push(closing); postMessage({ id: 0, method: 'close', args: [] }); } });
    Object.assign(mocks, { port: worker, workerData: { ...options, catalogPrices: {}, history } });
    vi.resetModules();
    const loaded = import('./activityReadWorker');
    return outer;
  }));
  return { fake, add };
}
const ids = async () => (await activityRead('day', localDay(Date.parse(at)))).map((e) => e.requestId).sort();

it('answers Activity reads while a history sync waits for ClickHouse, then merges what arrived', async () => {
  const { fake, add } = await start();
  add('first', 1);
  expect(await syncHistory({}, [])).toMatchObject({ state: 'ok' });
  expect(await ids()).toEqual(['first', 'here']);

  add('second', 2);
  fake.behavior.delayMs = 300;
  let settled = false;
  const sync = syncHistory({}, []).finally(() => { settled = true; });
  await vi.waitFor(() => expect(fake.requests.filter((r) => r.sql.includes('max(seq) AS high'))).toHaveLength(2), LOADED);
  expect(await ids()).toEqual(['first', 'here']);
  expect(settled).toBe(false);
  expect(await sync).toMatchObject({ state: 'ok' });
  expect(await ids()).toEqual(['first', 'here', 'second']);
});

it('ends a waiting sync when history stops or ClickHouse fails', async () => {
  const { fake, add } = await start();
  add('first', 1);
  fake.behavior.delayMs = 300;
  const stopped = syncHistory({}, []);
  await vi.waitFor(() => expect(fake.requests).not.toHaveLength(0), LOADED);
  stopHistory();
  expect(await stopped).toMatchObject({ state: 'unavailable' });

  Object.assign(fake.behavior, { delayMs: 0, status: 500 });
  expect(await syncHistory({}, [])).toMatchObject({ state: 'unavailable' });
  expect(await activityRead('day', localDay(Date.parse(at)))).toBe('local');
});
