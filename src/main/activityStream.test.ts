import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('./activityService', () => ({ activityLog: { call: vi.fn(), get unacknowledgedEvents() { return 0; } } }));
const eventsMock = vi.fn();
vi.mock('./managementClient', () => ({ management: { events: eventsMock } }));
vi.mock('./usagePoller', () => ({ usage: { poll: vi.fn() } }));
const { activityLog } = await import('./activityService');
const { activity, STREAM_APPEND_HIGH_WATER_MARK } = await import('./activityStream');
const { usage } = await import('./usagePoller');
afterEach(() => { void activity.stop(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); });
it('polls within two seconds of the first event under continuous traffic', async () => {
  vi.useFakeTimers();
  const stream = activity as unknown as { onMessage(event: string, data: string): void };
  stream.onMessage('usage', '{}');
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(500);
    stream.onMessage('usage', '{}');
  }
  expect(usage.poll).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2000);
  expect(usage.poll).toHaveBeenCalledTimes(2);
});

it('waits for buffered stream messages before stopping on shutdown', async () => {
  let finish!: () => void;
  const stream = activity as unknown as { reading: Promise<void> };
  stream.reading = new Promise<void>((resolve) => { finish = resolve; });
  let stopped = false;
  const stopping = activity.stop(true).then(() => { stopped = true; });
  await Promise.resolve();
  expect(stopped).toBe(false);
  finish();
  await stopping;
  expect(stopped).toBe(true);
});
it('still stops when the final stream read fails', async () => {
  const stream = activity as unknown as { reading: Promise<void> };
  stream.reading = Promise.reject(new Error('connection closed'));
  await expect(activity.stop(true)).resolves.toBeUndefined();
});

it('cancels a stalled reader when the quit budget expires', async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  const abort = new AbortController();
  const stream = activity as unknown as {
    abort: AbortController; running: Promise<void>; reading: Promise<void>;
    read(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<void>;
  };
  stream.abort = abort;
  stream.reading = stream.read(body, abort.signal);
  stream.running = stream.reading;
  const draining = activity.stop(true);
  await activity.stop(false);
  await draining;
  expect(cancel).toHaveBeenCalledOnce();
});

it('pauses a burst at the append high-water mark until the newest append is acknowledged', async () => {
  const highWaterMark = STREAM_APPEND_HIGH_WATER_MARK;
  const events = Array.from({ length: highWaterMark * 2 }, (_, id) => `event: request\ndata: {"request_id":"${id}"}\n\n`);
  const encoder = new TextEncoder();
  const chunks = [events.slice(0, highWaterMark + 1).join(''), events.slice(highWaterMark + 1).join('')];
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    const chunk = chunks.shift();
    if (chunk !== undefined) controller.enqueue(encoder.encode(chunk));
  });
  const pending: (() => void)[] = [];
  let peak = 0;
  vi.spyOn(activityLog, 'unacknowledgedEvents', 'get').mockImplementation(() => pending.length);
  vi.mocked(activityLog.call).mockImplementation(() => new Promise((resolve) => {
    pending.push(() => resolve(null));
    peak = Math.max(peak, pending.length);
  }));
  const body = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
  const abort = new AbortController();
  const stream = activity as unknown as { read(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<void> };
  const reading = stream.read(body, abort.signal);
  try {
    await setImmediate();
    expect(pending).toHaveLength(highWaterMark);
    expect(pull).toHaveBeenCalledTimes(1);

    for (const acknowledge of pending.splice(0, highWaterMark - 1)) acknowledge();
    await setImmediate();
    expect(pull).toHaveBeenCalledTimes(1);
    expect(pending).toHaveLength(1);

    pending.pop()!();
    await setImmediate();
    expect(pull).toHaveBeenCalledTimes(2);
    expect(pending).toHaveLength(highWaterMark);
    expect(peak).toBe(highWaterMark);
  } finally {
    abort.abort();
  }
  await reading;
});

it('tracks last acknowledged event id and sends Last-Event-ID on reconnect', async () => {
  vi.useFakeTimers();
  const pending: (() => void)[] = [];
  vi.mocked(activityLog.call).mockImplementation(() => new Promise((resolve) => {
    pending.push(() => resolve(null));
  }));

  const encoder = new TextEncoder();
  const makeStream = (chunks: string[]) => new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });

  // First connection gets ready (cursor boot-0) + 2 requests, then drops.
  eventsMock
    .mockResolvedValueOnce(makeStream([
      'id: boot-0\nevent: ready\ndata: {}\n\n',
      'id: boot-1\nevent: request\ndata: {"request_id":"r1"}\n\n',
      'id: boot-2\nevent: request\ndata: {"request_id":"r2"}\n\n',
    ]))
    .mockImplementationOnce((signal: AbortSignal) => new Promise<ReadableStream<Uint8Array>>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));

  activity.setLastEventId(null);
  activity.start();
  await vi.waitFor(() => expect(pending).toHaveLength(2));

  // Before appends commit, lastEventId stays at ready cursor (boot-0).
  expect(activity.getLastEventId()).toBe('boot-0');
  // Out-of-order commit of boot-2 must not skip uncommitted boot-1.
  pending[1]!();
  await Promise.resolve();
  expect(activity.getLastEventId()).toBe('boot-0');
  // Committing boot-1 advances contiguously through boot-2.
  pending[0]!();
  await Promise.resolve();
  expect(activity.getLastEventId()).toBe('boot-2');

  // Reconnect passes Last-Event-ID: boot-2.
  await vi.advanceTimersByTimeAsync(2_000);
  expect(eventsMock).toHaveBeenCalledTimes(2);
  expect(eventsMock.mock.calls[1]![1]).toBe('boot-2');
  await activity.stop();
});

it('freezes the cursor across a failed append and forces Last-Event-ID replay on reconnect', async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let call = 0;
  vi.mocked(activityLog.call).mockImplementation(() => {
    call++;
    if (call === 1) return Promise.reject(new Error('sqlite busy'));
    return Promise.resolve(null);
  });

  const encoder = new TextEncoder();
  let controller1!: ReadableStreamDefaultController<Uint8Array>;
  const stream1 = new ReadableStream<Uint8Array>({
    start(controller) {
      controller1 = controller;
      controller.enqueue(encoder.encode(
        'id: boot-10\nevent: ready\ndata: {}\n\n' +
        'id: boot-11\nevent: request\ndata: {"request_id":"r11"}\n\n' +
        'id: boot-12\nevent: request\ndata: {"request_id":"r12"}\n\n',
      ));
    },
  });

  eventsMock
    .mockResolvedValueOnce(stream1)
    .mockImplementationOnce((signal: AbortSignal) => new Promise<ReadableStream<Uint8Array>>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));

  activity.setLastEventId(null);
  activity.start();
  await vi.waitFor(() => expect(call).toBe(2));
  await Promise.resolve();
  // boot-11 failed so boot-12 succeeding must NOT advance the cursor past boot-10!
  expect(activity.getLastEventId()).toBe('boot-10');

  // Reconnect is triggered automatically with Last-Event-ID: boot-10 so boot-11 replays.
  await vi.advanceTimersByTimeAsync(2_000);
  expect(eventsMock).toHaveBeenCalledTimes(2);
  expect(eventsMock.mock.calls[1]![1]).toBe('boot-10');
  void controller1;
  await activity.stop();
});

it('stops without waiting out the reconnect delay when the proxy closed the stream first', async () => {
  vi.useFakeTimers();
  // The proxy exits at quit: its stream ends before stop() marks the stream draining.
  eventsMock.mockResolvedValueOnce(new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } }));
  activity.start();
  await vi.waitFor(() => expect(eventsMock).toHaveBeenCalledOnce());
  await setImmediate();
  let stopped = false;
  const stopping = activity.stop(true).then(() => { stopped = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(stopped).toBe(true);
  await stopping;
  expect(eventsMock).toHaveBeenCalledOnce();
});
