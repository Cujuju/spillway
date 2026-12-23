import { EventEmitter } from 'node:events';
import { ACTIVITY_QUEUE_CAP } from './activityRpc';
import { activityLog } from './activityService';
import { management } from './managementClient';
import { parseActivityEvent, SseParser } from './sse';
import { usage } from './usagePoller';

/** Bound event-triggered staleness even while requests keep arriving. */
const USAGE_REFRESH_DELAY_MS = 2_000;
/** The stream drops when the proxy restarts or reloads; reconnect while it should be running. */
const RECONNECT_MS = 2_000;
/** Reserve one tenth of the writer queue for archive captures, pruning, and ClickHouse acknowledgments. */
const STREAM_APPEND_QUEUE_RESERVE = Math.ceil(ACTIVITY_QUEUE_CAP / 10);
export const STREAM_APPEND_HIGH_WATER_MARK = ACTIVITY_QUEUE_CAP - STREAM_APPEND_QUEUE_RESERVE;
/** Stream events that only mean "reload usage" (docs/desktop-api.md in the fork). */
const USAGE_RELOAD_EVENTS = new Set(['ready', 'resync', 'usage']);

/** Reads the proxy's live request stream: stores each attempt and refreshes usage when traffic changed it. */
class ActivityStream extends EventEmitter {
  private reading: Promise<void> = Promise.resolve();
  private draining = false;
  private running: Promise<void> = Promise.resolve();
  private abort: AbortController | null = null;
  private streamAbort: AbortController | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private lastEventId: string | null = null;
  private cursorFrozen = false;
  /** FIFO list of in-flight event IDs so lastEventId only advances past committed events. */
  private pendingIds: { id: string; done: boolean; failed: boolean }[] = [];

  getLastEventId(): string | null {
    return this.lastEventId;
  }

  setLastEventId(id: string | null): void {
    this.lastEventId = id && id.trim() ? id.trim() : null;
    this.cursorFrozen = false;
    this.pendingIds = [];
  }

  start(): void {
    void this.stop();
    this.draining = false;
    const abort = new AbortController();
    this.abort = abort;
    this.running = this.run(abort.signal);
  }

  async stop(drain = false): Promise<void> {
    this.draining = true;
    if (drain) await this.reading.catch(() => undefined);
    this.abort?.abort();
    this.abort = null;
    this.streamAbort?.abort();
    this.streamAbort = null;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    return this.running;
  }

  private async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const attempt = new AbortController();
      const onStop = () => attempt.abort();
      signal.addEventListener('abort', onStop, { once: true });
      this.streamAbort = attempt;
      try {
        this.cursorFrozen = false;
        this.pendingIds = [];
        const body = await management.events(attempt.signal, this.lastEventId);
        this.reading = this.read(body, attempt.signal);
        await this.reading;
      } catch (err) {
        if (signal.aborted) return;
        if (!attempt.signal.aborted) {
          console.error('[activity] stream failed:', err instanceof Error ? err.message : err);
        }
      } finally {
        signal.removeEventListener('abort', onStop);
        if (this.streamAbort === attempt) this.streamAbort = null;
      }
      // A dropped stream may have missed events; the next poll catches usage up.
      if (signal.aborted || this.draining) return;
      this.scheduleUsageRefresh();
      // Abortable: stop() awaits this loop, and a quit ends the stream before it sets draining.
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, RECONNECT_MS);
        signal.addEventListener('abort', done, { once: true });
      });
    }
  }

  private async read(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<void> {
    const parser = new SseParser();
    const decoder = new TextDecoder();
    const reader = body.getReader();
    const cancel = () => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) return;
        for (const msg of parser.push(decoder.decode(value, { stream: true }))) {
          if (signal.aborted) return;
          const append = this.onMessage(msg.event, msg.data, msg.id);
          if (append && activityLog.unacknowledgedEvents >= STREAM_APPEND_HIGH_WATER_MARK) {
            await new Promise<void>((resolve) => {
              const resume = () => {
                signal.removeEventListener('abort', resume);
                resolve();
              };
              signal.addEventListener('abort', resume, { once: true });
              void append.then(resume, resume);
            });
          }
        }
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
  }

  private flushPendingIds(): void {
    while (this.pendingIds.length > 0 && this.pendingIds[0]!.done) {
      const head = this.pendingIds.shift()!;
      if (head.failed) {
        // Freeze the cursor and reconnect so Last-Event-ID replays the failed event (deduped by identityKey).
        this.cursorFrozen = true;
        this.pendingIds = [];
        this.streamAbort?.abort();
        return;
      }
      if (!this.cursorFrozen) this.lastEventId = head.id;
    }
  }

  private onMessage(event: string, data: string, id?: string): Promise<void> | void {
    // ready: carries the stream's initial/resync cursor; usage/resync reload quota snapshots.
    if (event === 'ready' && id !== undefined && !this.cursorFrozen && this.pendingIds.length === 0) {
      this.lastEventId = id;
    }
    if (USAGE_RELOAD_EVENTS.has(event)) return this.scheduleUsageRefresh();
    if (event !== 'request') return;
    const e = parseActivityEvent(data);
    if (!e) {
      if (id !== undefined && !this.cursorFrozen) {
        if (this.pendingIds.length === 0) this.lastEventId = id;
        else this.pendingIds.push({ id, done: true, failed: false });
      }
      return;
    }
    const pending = id === undefined || this.cursorFrozen ? null : { id, done: false, failed: false };
    if (pending) this.pendingIds.push(pending);
    return activityLog.call('append', e).then((stored) => {
      if (pending) {
        pending.done = true;
        this.flushPendingIds();
      }
      if (stored) this.emit('event', stored);
      this.scheduleUsageRefresh();
    }).catch((err) => {
      if (pending) {
        pending.done = true;
        pending.failed = true;
        this.flushPendingIds();
      }
      console.error('[activity] request not stored:', err);
      this.scheduleUsageRefresh();
    });
  }

  private scheduleUsageRefresh(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void usage.poll();
    }, USAGE_REFRESH_DELAY_MS);
  }
}

export const activity = new ActivityStream();
