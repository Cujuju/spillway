import type { MobilePartDelay } from '@shared/mobileCompanion';

export type BoundedRead<T> = { value: T; delay?: MobilePartDelay } | { value: undefined; delay: { state: 'unavailable' } };

interface ReadEntry<T> {
  last?: { value: T; at: number };
  pending?: Promise<T>;
}

/** One read per key in flight, and each key's last settled result. */
export class LastKnownReads<T> {
  private readonly entries = new Map<string, ReadEntry<T>>();

  constructor(private readonly options: { deadlineMs: number; maxAgeMs?: number }) {}

  current(key: string, start: () => Promise<T>): Promise<T> {
    const entry: ReadEntry<T> = this.entries.get(key) ?? {};
    const at = Date.now();
    if (entry.last && at - entry.last.at < (this.options.maxAgeMs ?? 0)) return Promise.resolve(entry.last.value);
    if (entry.pending) return entry.pending;

    this.entries.set(key, entry);
    entry.pending = start().then((value) => {
      entry.last = { value, at };
      return value;
    }).finally(() => { entry.pending = undefined; });
    return entry.pending;
  }

  /** A timeout leaves the read running so its result can serve the next request. */
  async bounded(key: string, start: () => Promise<T>): Promise<BoundedRead<T>> {
    const read = this.current(key, start);
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<BoundedRead<T>>((resolve) => {
      timer = setTimeout(() => {
        const last = this.entries.get(key)?.last;
        resolve(last
          ? { value: last.value, delay: { state: 'stale', at: last.at } }
          : { value: undefined, delay: { state: 'unavailable' } });
      }, this.options.deadlineMs);
    });
    return Promise.race([read.then((value) => ({ value })), deadline]).finally(() => clearTimeout(timer));
  }

  /** Pending reads only update their detached entries. */
  clear(): void {
    this.entries.clear();
  }
}
