import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { ActivityRpc, ACTIVITY_QUEUE_CAP, ACTIVITY_RESTART_BACKOFF_MS, APPEND_BATCH_EVENTS, type RpcPort } from './activityRpc';
import type { Request } from './activityProtocol';
import { createQuotaReceiver, quotaSnapshot } from './quotaSamples';
class Port extends EventEmitter implements RpcPort {
  sent: Request[] = [];
  postMessage(request: Request): void { this.sent.push(request); }
  reply(value?: unknown, error?: string): void { this.emit('message', { id: this.sent.at(-1)!.id, value, error }); }
  /** Answers the last request; an append batch stores every event as `{ id: requestId }`. */
  ack(value?: unknown): void {
    const last = this.sent.at(-1)!;
    this.reply(last.method === 'appendBatch' ? { stored: last.args[0].map((e) => ({ id: e.requestId })) } : value);
  }
}
const label = (r: Request) => r.method === 'appendBatch' ? r.args[0].map((e) => e.requestId) : r.method;
afterEach(() => vi.useRealTimers());
it('shares immutable quota history per port and replays a complete snapshot on restart', async () => {
  vi.useFakeTimers();
  const ports: Port[] = [];
  const rpc = new ActivityRpc(() => { const port = new Port(); ports.push(port); return port; });
  rpc.start();
  const port = ports[0]!;
  const receive = createQuotaReceiver();
  const quota = { samples: quotaSnapshot([{ at: '2026-01-01', used: {} }]), credentials: [] };
  const first = rpc.call('planWindows', quota);
  const sent = structuredClone(port.sent[0]!);
  expect(sent.quotaSamples).toBe('replace');
  receive(sent);
  port.reply([]);
  await first;
  const second = rpc.call('compare', {} as never, { ...quota });
  const wire = structuredClone(port.sent[1]!);
  expect(wire.quotaSamples).toBe('reuse');
  expect(wire.args[1]).toEqual({ credentials: [], samples: [] });
  expect(() => createQuotaReceiver()(wire)).toThrow('Missing quota history');
  receive(wire);
  expect(wire.args[1]).toEqual(quota);
  port.emit('error', new Error('crash'));
  await vi.advanceTimersByTimeAsync(ACTIVITY_RESTART_BACKOFF_MS);
  const next = ports[1]!;
  expect(next.sent[0]!.quotaSamples).toBe('replace');
  expect(next.sent[0]!.args[1]).toEqual(quota);
  next.reply(null);
  await second;
  const changed = rpc.call('planWindows', { ...quota, samples: quotaSnapshot([]) });
  expect(next.sent[1]!.quotaSamples).toBe('replace');
  next.reply([]);
  await changed;
  rpc.cancel();
});

it('serializes requests and propagates errors without blocking later calls', async () => {
  const port = new Port();
  const rpc = new ActivityRpc(() => port);
  rpc.start();
  const first = rpc.call('days');
  const failure = rpc.call('coverage');
  const rejected = expect(failure).rejects.toThrow('query failed');
  const last = rpc.call('totalsList');
  expect(port.sent.map((r) => r.method)).toEqual(['days']);
  port.reply(['today']);
  expect(await first).toEqual(['today']);
  port.reply(undefined, 'query failed');
  await rejected;
  port.reply([]);
  expect(await last).toEqual([]);
  expect(port.sent.map((r) => r.method)).toEqual(['days', 'coverage', 'totalsList']);
});
it('replays only the unacknowledged head after a crash, then drains before close', async () => {
  vi.useFakeTimers();
  const ports: Port[] = [];
  const rpc = new ActivityRpc(() => { const port = new Port(); ports.push(port); return port; });
  const failed = vi.fn();
  rpc.on('failure', failed);
  rpc.start();
  const first = rpc.call('prune');
  const second = rpc.call('days');
  ports[0]!.emit('error', new Error('crash'));
  ports[0]!.emit('exit', 1);
  await vi.advanceTimersByTimeAsync(ACTIVITY_RESTART_BACKOFF_MS);
  expect(failed).toHaveBeenCalledTimes(1);
  expect(ports[1]!.sent[0]).toEqual(ports[0]!.sent[0]);
  ports[1]!.reply();
  await first;
  const closing = rpc.close();
  expect(ports[1]!.sent.at(-1)!.method).toBe('days');
  ports[1]!.reply([]);
  await second;
  expect(ports[1]!.sent.at(-1)!.method).toBe('close');
  ports[1]!.reply();
  await closing;
  ports[1]!.emit('exit', 0);
  await vi.advanceTimersByTimeAsync(ACTIVITY_RESTART_BACKOFF_MS);
  expect(ports).toHaveLength(2);
  await expect(rpc.call('days')).rejects.toThrow('closed');
});

it('retains a failed proxy write for retry ahead of queries and shutdown', async () => {
  vi.useFakeTimers();
  const port = new Port();
  const rpc = new ActivityRpc(() => port);
  rpc.start();
  const failure = vi.fn();
  rpc.on('failure', failure);
  const write = rpc.call('append', {} as import('@shared/types').ActivityEvent);
  const close = rpc.close();
  port.reply(undefined, 'disk temporarily unavailable');
  expect(failure).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(ACTIVITY_RESTART_BACKOFF_MS);
  expect(port.sent.map((r) => r.method)).toEqual(['appendBatch', 'appendBatch']);
  expect(port.sent[0]).toEqual(port.sent[1]);
  port.reply({ stored: [{ id: 1 }] });
  expect(await write).toEqual({ id: 1 });
  expect(port.sent.at(-1)!.method).toBe('close');
  port.reply();
  await close;
});

it('bounds outages, drops the oldest append, and reports the cumulative loss', async () => {
  const port = new Port();
  const rpc = new ActivityRpc(() => port);
  const failure = vi.fn();
  rpc.on('overflow', failure);
  const writes = Array.from({ length: 4_002 }, (_, i) =>
    rpc.call('append', { requestId: String(i) } as import('@shared/types').ActivityEvent).catch(() => null));
  expect(rpc.droppedEvents).toBe(2);
  expect(failure.mock.lastCall?.[0]).toContain('2');
  expect(await writes[0]).toBeNull();
  expect(ACTIVITY_QUEUE_CAP).toBe(4_000);
  rpc.start();
  expect(label(port.sent[0]!).slice(0, 2)).toEqual(['2', '3']);
  const progress = vi.fn();
  rpc.on('progress', progress);
  port.emit('message', { event: 'progress', value: { state: 'idle', error: null } });
  expect(progress.mock.lastCall?.[0].error).toContain('2 unacknowledged events dropped');
  rpc.cancel();
  await Promise.all(writes);
});

it('does not move an overflowing backlog into a stalled worker port', async () => {
  const port = new Port();
  const rpc = new ActivityRpc(() => port);
  rpc.start();
  const writes = Array.from({ length: ACTIVITY_QUEUE_CAP + 3 }, (_, i) =>
    rpc.call('append', { requestId: String(i) } as import('@shared/types').ActivityEvent).catch(() => null));
  expect(port.sent).toHaveLength(1);
  port.ack();
  expect(port.sent).toHaveLength(2);
  expect(label(port.sent[1]!)).toEqual(Array.from({ length: APPEND_BATCH_EVENTS }, (_, i) => String(i + 3)));
  rpc.cancel();
  await Promise.all(writes);
});

it('sends priority calls right after the in-flight call, in their own order, and batches appends between other calls', async () => {
  const port = new Port();
  const rpc = new ActivityRpc(() => port);
  rpc.start();
  const append = (id: string) => rpc.call('append', { requestId: id } as import('@shared/types').ActivityEvent);
  const calls = [append('head'), append('a'), rpc.call('archiveIngestBatch', []), append('b'), rpc.call('clickhouseClear'), rpc.call('thinking', {} as never, []), rpc.call('planMeasurements', {} as never, {}, { state: 'off' }), rpc.call('activityOlderBoundaries'), rpc.call('sessionUsage', {}), append('c')];
  for (let i = 0; i < calls.length; i++) port.ack();
  await Promise.all(calls);
  expect(port.sent.map(label)).toEqual([['head'], 'clickhouseClear', 'thinking', 'planMeasurements', 'activityOlderBoundaries', ['a'], 'archiveIngestBatch', ['b'], 'sessionUsage', ['c']]);
});

it('keeps a failed append at the head ahead of a ClickHouse control', async () => {
  vi.useFakeTimers();
  const port = new Port();
  const rpc = new ActivityRpc(() => port);
  rpc.start();
  const write = rpc.call('append', {} as import('@shared/types').ActivityEvent);
  port.reply(undefined, 'disk temporarily unavailable');
  const clear = rpc.call('clickhouseClear');
  await vi.advanceTimersByTimeAsync(ACTIVITY_RESTART_BACKOFF_MS);
  port.ack();
  port.ack();
  await Promise.all([write, clear]);
  expect(port.sent.map((r) => r.method)).toEqual(['appendBatch', 'appendBatch', 'clickhouseClear']);
});

it('drains a replay backlog in batches; a priority call waits one batch, the Agent API read waits for every queued append', async () => {
  const port = new Port();
  const rpc = new ActivityRpc(() => port);
  rpc.start();
  const backlog = 2_000;
  const writes = Array.from({ length: backlog }, (_, i) => rpc.call('append', { requestId: String(i) } as import('@shared/types').ActivityEvent));
  const status = rpc.call('archiveStatus');
  const usage = rpc.call('sessionUsage', {});
  // Each answer sends the next request; the loop ends once an answer sends nothing new.
  for (let answered = 0; port.sent.length > answered;) {
    answered = port.sent.length;
    port.ack({ total: 1 });
  }
  expect(await status).toEqual({ total: 1 });
  expect(await usage).toEqual({ total: 1 });
  expect((await Promise.all(writes)).map((stored) => (stored as unknown as { id: string }).id)).toEqual(writes.map((_, i) => String(i)));
  expect(port.sent.findIndex((r) => r.method === 'archiveStatus')).toBe(1);
  expect(port.sent.at(-1)?.method).toBe('sessionUsage');
  expect(port.sent.length).toBe(3 + Math.ceil((backlog - 1) / APPEND_BATCH_EVENTS));
});

it('acknowledges a batch up to its failed append, then retries from that append', async () => {
  vi.useFakeTimers();
  const port = new Port();
  const rpc = new ActivityRpc(() => port);
  const failure = vi.fn();
  rpc.on('failure', failure);
  rpc.start();
  const append = (id: string) => rpc.call('append', { requestId: id } as import('@shared/types').ActivityEvent);
  const head = append('head');
  const rest = ['a', 'b', 'c'].map(append);
  port.reply({ stored: [{ id: 'head' }] });
  await head;
  expect(port.sent.at(-1)).toMatchObject({ method: 'appendBatch', args: [[{ requestId: 'a' }, { requestId: 'b' }, { requestId: 'c' }]] });
  port.reply({ stored: [{ id: 'a' }], error: 'disk temporarily unavailable' });
  expect(await rest[0]).toEqual({ id: 'a' });
  expect(failure).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(ACTIVITY_RESTART_BACKOFF_MS);
  expect(port.sent.at(-1)).toMatchObject({ method: 'appendBatch', args: [[{ requestId: 'b' }, { requestId: 'c' }]] });
  port.reply({ stored: [{ id: 'b' }, { id: 'c' }] });
  expect(await Promise.all(rest)).toEqual([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
});

it('forwards migration progress while a worker request is waiting', async () => {
  const port = new Port();
  const rpc = new ActivityRpc(() => port);
  const migration = vi.fn();
  rpc.on('migration', migration);
  rpc.start();
  const waiting = rpc.call('days');
  const value = { state: 'migrating', done: 0, total: 19 };
  port.emit('message', { event: 'migration', value });
  expect(migration).toHaveBeenCalledWith(value);
  expect(port.sent).toHaveLength(1);
  port.reply([]);
  expect(await waiting).toEqual([]);
  rpc.cancel();
});
