import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MOBILE_INPUT_DEADLINE_MS as deadlineMs } from '@shared/mobileCompanion';
import { LastKnownReads } from './lastKnownRead';

const maxAgeMs = 2 * deadlineMs;
const stalled = new Promise<never>(() => {});

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('shares a stalled read, reuses its late result, then reports its start time when stale', async () => {
  const reads = new LastKnownReads<string>({ deadlineMs, maxAgeMs });
  let finish!: (value: string) => void;
  const first = new Promise<string>((resolve) => { finish = resolve; });
  const start = vi.fn().mockReturnValueOnce(first).mockReturnValue(stalled);
  const at = Date.now();
  const reply = reads.bounded('7d', start);
  await vi.advanceTimersByTimeAsync(deadlineMs);
  await expect(reply).resolves.toEqual({ value: undefined, delay: { state: 'unavailable' } });

  const pending = reads.current('7d', start);
  expect(start).toHaveBeenCalledTimes(1);
  finish('local');
  await pending;
  await expect(reads.bounded('7d', start)).resolves.toEqual({ value: 'local' });
  expect(start).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(maxAgeMs - deadlineMs);
  const expired = reads.bounded('7d', start);
  await vi.advanceTimersByTimeAsync(deadlineMs);
  await expect(expired).resolves.toEqual({ value: 'local', delay: { state: 'stale', at } });
});

it('forgets both completed and in-flight reads on clear', async () => {
  const reads = new LastKnownReads<string>({ deadlineMs });
  await reads.current('7d', async () => 'old');
  const pending = reads.current('30d', async () => 'late');
  reads.clear();
  await pending;
  const replies = ['7d', '30d'].map((key) => reads.bounded(key, () => stalled));
  await vi.advanceTimersByTimeAsync(deadlineMs);
  for (const reply of replies) {
    await expect(reply).resolves.toEqual({ value: undefined, delay: { state: 'unavailable' } });
  }
});
