import { EventEmitter } from 'node:events';
import { createQuotaSender } from './quotaSamples';
import { PRIORITY_ACTIVITY_METHODS, type ActivityMethods as BaseMethods, type AppendBatchResult, type EvalMethods, type HistoryMethods, type Reply, type Request, type WorkerMessage } from './activityProtocol';
type ActivityMethods = BaseMethods & EvalMethods & HistoryMethods;
/** One second avoids a hot crash loop while keeping queued proxy events close to real time. */
export const ACTIVITY_RESTART_BACKOFF_MS = 1_000;
/** Assumption: 2,000 events/hour; retain two hours of worker outage in memory. */
export const ACTIVITY_QUEUE_CAP = 4_000;
/** Queued appends per round trip; bounds a priority call's wait behind a startup replay to one batch, ~110 ms on an M4 Max (#491). */
export const APPEND_BATCH_EVENTS = 64;
export interface RpcPort extends EventEmitter { postMessage(message: Request): void; terminate?(): unknown }
interface Pending { request: Request; resolve(value: unknown): void; reject(error: Error): void }
/** The request on the wire and the queued calls it answers: one call, or a run of appends sent as one `appendBatch`. */
interface InFlight { request: Request; items: Pending[] }
/** Keeps unacknowledged requests in order across crashes; database mutations must be replay-safe. */
export class ActivityRpc extends EventEmitter {
  private port: RpcPort | null = null;
  private encode = createQuotaSender();
  private pending: Pending[] = [];
  private nextId = 0;
  private inFlight: InFlight | null = null;
  droppedEvents = 0;
  get unacknowledgedEvents(): number { return this.pending.filter((p) => p.request.method === 'append').length; }
  /** A WAL read can bypass a long turn report without overtaking an earlier configuration or data change. */
  get computingTurnsOnly(): boolean {
    const method = this.inFlight?.request.method;
    return (method === 'compare' || method === 'thinking') && this.pending.every(({ request }) =>
      request.method === 'compare' || request.method === 'thinking' || request.method === 'clickhouseStatus');
  }
  private retry: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private closing = false;
  private closeRequest: Promise<void> | undefined;
  constructor(private factory: () => RpcPort) { super(); }
  start(): void {
    if (this.closed || this.port) return;
    try {
      const port = this.factory();
      this.encode = createQuotaSender();
      this.port = port;
      port.on('message', (message: WorkerMessage) => {
        if (this.port !== port) return;
        if ('event' in message) {
          if (message.event === 'progress' && this.droppedEvents) message.value.error = this.dropNotice();
          this.emit(message.event, 'value' in message ? message.value : undefined);
          return;
        }
        if (message.id !== this.inFlight?.request.id) return;
        const { items } = this.inFlight;
        this.inFlight = null;
        if (items[0]!.request.method === 'append') { this.settleAppends(items, message); return; }
        const item = this.pending[0];
        if (!item || item !== items[0]) { this.send(); return; }
        this.pending.shift();
        if (message.error !== undefined) item.reject(new Error(message.error));
        else item.resolve(message.value);
        if (item.request.method === 'close') { this.closed = true; this.port = null; }
        else this.send();
      });
      const failed = (error: unknown) => {
        if (this.port !== port) return;
        this.port = null;
        this.inFlight = null;
        clearTimeout(this.retry);
        this.emit('failure', `Activity worker stopped; retrying in ${ACTIVITY_RESTART_BACKOFF_MS} ms: ${String(error)}`);
        this.retry = setTimeout(() => this.start(), ACTIVITY_RESTART_BACKOFF_MS);
      };
      port.on('error', failed);
      port.on('exit', (code) => failed(`exit ${code}`));
      this.send();
    } catch (e) {
      this.emit('failure', String(e));
      this.retry = setTimeout(() => this.start(), ACTIVITY_RESTART_BACKOFF_MS);
    }
  }
  call<K extends keyof ActivityMethods>(method: K, ...args: Parameters<ActivityMethods[K]>): Promise<Awaited<ReturnType<ActivityMethods[K]>>> {
    if (this.closed || (this.closing && method !== 'close')) return Promise.reject(new Error('Activity worker closed'));
    return new Promise((resolve, reject) => {
      if (this.pending.length >= ACTIVITY_QUEUE_CAP && method !== 'close') {
        const index = this.pending.findIndex((p) => p.request.method === 'append');
        if (index < 0) { reject(new Error('Activity queue full')); return; }
        const [dropped] = this.pending.splice(index, 1);
        dropped!.reject(new Error('Activity queue overflow'));
        this.droppedEvents++;
        this.emit('overflow', this.dropNotice());
        if (index === 0) { clearTimeout(this.retry); this.send(); }
      }
      this.enqueue({ request: { id: ++this.nextId, method, args } as Request, resolve: resolve as (value: unknown) => void, reject });
      if (this.pending.length === 1) this.send();
    });
  }
  /** FIFO, except priority calls go right behind the head (in flight or awaiting retry) and earlier priority calls. */
  private enqueue(item: Pending): void {
    const priority = (p: Pending) => PRIORITY_ACTIVITY_METHODS.has(p.request.method);
    if (!priority(item)) { this.pending.push(item); return; }
    let index = Math.max(this.inFlightCount(), Math.min(1, this.pending.length));
    while (index < this.pending.length && priority(this.pending[index]!)) index++;
    this.pending.splice(index, 0, item);
  }
  private dropNotice(): string { return `Activity queue overflow: ${this.droppedEvents} unacknowledged events dropped (oldest first).`; }
  /** Queued calls the in-flight request answers; overflow may have dropped some of them. */
  private inFlightCount(): number {
    return this.inFlight ? this.inFlight.items.filter((item) => this.pending.includes(item)).length : 0;
  }
  /** Resolves the acknowledged prefix; a failed append and the rest stay queued for retry. */
  private settleAppends(items: Pending[], message: Reply): void {
    const result = message.value as AppendBatchResult | undefined;
    const stored = result?.stored ?? [];
    for (const [i, item] of items.slice(0, stored.length).entries()) {
      const index = this.pending.indexOf(item);
      if (index < 0) continue;
      this.pending.splice(index, 1);
      item.resolve(stored[i]);
    }
    const error = message.error ?? result?.error;
    if (error === undefined) { this.send(); return; }
    this.emit('failure', `Activity write failed; queued for retry: ${error}`);
    this.retry = setTimeout(() => this.send(), ACTIVITY_RESTART_BACKOFF_MS);
  }
  private send(): void {
    if (!this.port || !this.pending[0] || this.inFlight) return;
    const head = this.pending[0];
    let end = 1;
    if (head.request.method === 'append') {
      while (end < this.pending.length && end < APPEND_BATCH_EVENTS && this.pending[end]!.request.method === 'append') end++;
    }
    const items = this.pending.slice(0, end);
    const request: Request = head.request.method === 'append'
      ? { id: head.request.id, method: 'appendBatch', args: [items.map((item) => (item.request as Extract<Request, { method: 'append' }>).args[0])] }
      : head.request;
    this.inFlight = { request, items };
    try { this.port.postMessage(this.encode(request)); }
    catch (e) { this.port.emit('error', e); }
  }
  /** Discards unacknowledged calls and prevents late worker messages from restarting retries. */
  cancel(): void {
    this.closed = true;
    clearTimeout(this.retry);
    const port = this.port;
    this.port = null;
    this.inFlight = null;
    void port?.terminate?.();
    for (const item of this.pending.splice(0)) item.reject(new Error('Activity worker closed'));
  }
  close(): Promise<void> {
    this.closing = true;
    return this.closeRequest ??= this.call('close').then(() => clearTimeout(this.retry));
  }
  /**
   * Quit deadline: drops queued calls, gives the worker `graceMs` to close, then terminates it.
   * Closing stops its macOS file watchers; terminating a worker with one open hangs the app's exit.
   */
  async abandon(graceMs: number): Promise<void> {
    if (!this.closed && this.port) {
      clearTimeout(this.retry);
      for (const item of this.pending.splice(this.inFlightCount())) item.reject(new Error('Activity worker closed'));
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.close().catch(() => undefined), new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); })]);
      clearTimeout(timer);
    }
    this.cancel();
  }
}
