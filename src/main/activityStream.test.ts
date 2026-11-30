import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('./activityService', () => ({ activityLog: { call: vi.fn(), get unacknowledgedEvents() { return 0; } } }));
vi.mock('./managementClient', () => ({ management: {} }));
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
