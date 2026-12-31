import type { OutputTiming } from '@shared/outputTiming';
import type { ActivityEvent } from '@shared/types';
import { ChangeCursor } from './activityChanges';
import type { Db } from './activityDb';
import { connectionStatements } from './connectionStatements';
import { PRUNING_BEFORE_KEY, retainedDaySql } from './requestPrune';

/** The fields reports read. Leaving out ids, traces, user agents and most of the timing detail keeps a held request small. */
export type RequestFacts = Pick<ActivityEvent, 'at' | 'source' | 'provider' | 'model' | 'effectiveModel' | 'reasoningEffort' | 'authIndex' | 'client'
  | 'sessionId' | 'clientVersion' | 'settingsHash' | 'stream' | 'failed' | 'statusCode' | 'error' | 'latencyMs' | 'ttftMs' | 'inputTokens' | 'outputTokens'
  | 'cachedTokens' | 'cacheWriteTokens' | 'cacheWrite1hTokens' | 'cacheWriteLongTokens' | 'thinkingTokens' | 'tier' | 'upstreamTransport'>
  & { outputTiming?: Pick<OutputTiming, 'sampleTokens' | 'sampleMs'> | null };
export class HeldRequest {
  private ms: number | undefined;
  constructor(readonly id: number, readonly day: string, readonly e: RequestFacts) {}
  get atMs(): number { return this.ms ??= Date.parse(this.e.at); }
}
interface Row { id: number; day: string; event: string }

const statementsFor = connectionStatements({
  inWindow: `SELECT id, day, event FROM requests WHERE day BETWEEN ? AND ? AND ${retainedDaySql()}`,
  // Named schema: the history reader's own view hides this key, and its requests view drops the days before it.
  cutoff: `SELECT value FROM main.meta WHERE key = '${PRUNING_BEFORE_KEY}'`,
  byIds: `SELECT id, day, event FROM requests WHERE id IN (SELECT value FROM json_each(?)) AND ${retainedDaySql()}`,
});
/** V8's JSON.parse already returns one shared string for each distinct value this short. */
const SHARED_LENGTH = 10;
const byId = (a: HeldRequest, b: HeldRequest) => a.id - b.id;
// Held requests take memory in proportion to the days read; this spans reading a tab and changing its range.
export const IDLE_RELEASE_MS = 5 * 60_000;

/** Decoded requests for the days reports have read, kept current from the change log. Shared by every report on a connection. */
export class RetainedRequests {
  private held: { db: Db; from: string; to: string; cutoff: string | null; days: Map<string, HeldRequest[]> } | null = null;
  private readonly cursor = new ChangeCursor<number>('requests');
  /** Each distinct model, session or error is one string, however many requests repeat it. */
  private strings = new Map<string, string>();
  private release: NodeJS.Timeout | undefined;
  /** The days read since the last release check. */
  private used: { from: string; to: string } | null = null;

  /** Requests stored on days [from, to], by day then id. Call inside the report's transaction. */
  read(db: Db, from: string, to: string): HeldRequest[] {
    // A failed read may have moved the cursor past rows it never held.
    try { return this.current(db, from, to); }
    catch (error) { this.clear(); throw error; }
  }

  private current(db: Db, from: string, to: string): HeldRequest[] {
    const cutoff = (statementsFor(db).cutoff.get() as { value: string } | undefined)?.value ?? null;
    if (this.held && (this.held.db !== db || this.held.cutoff !== cutoff || !this.refresh(db))) this.clear();
    // Filling the gap to a separate range could decode months nobody asked for.
    if (this.held && (from > this.held.to || to < this.held.from)) this.held = null;
    if (!this.held) {
      this.cursor.reset(db);
      this.held = { db, from, to, cutoff, days: new Map() };
      this.load(from, to);
    }
    const held = this.held;
    if (from < held.from) { this.load(from, held.from, held.from); held.from = from; }
    if (to > held.to) { this.load(held.to, to, held.to); held.to = to; }
    this.used = this.used ? { from: from < this.used.from ? from : this.used.from, to: to > this.used.to ? to : this.used.to } : { from, to };
    this.release ??= setInterval(() => this.releaseUnused(), IDLE_RELEASE_MS).unref();
    return [...held.days.keys()].filter((day) => day >= from && day <= to).sort().flatMap((day) => held.days.get(day)!);
  }

  /** Drops everything; call when rows change without a log entry (a history sync, another file). */
  clear(): void {
    clearInterval(this.release);
    this.release = undefined;
    this.used = null;
    this.held = null;
    this.strings.clear();
  }

  /** Lets go of days no report has read since the last check, so polling one week doesn't keep a year. */
  private releaseUnused(): void {
    const { held, used } = this;
    if (!held || !used) { this.clear(); return; }
    this.used = null;
    if (used.from > held.from) held.from = used.from;
    if (used.to < held.to) held.to = used.to;
    for (const day of held.days.keys()) if (day < held.from || day > held.to) held.days.delete(day);
    this.strings.clear();
  }

  /** `except` is a day already held. */
  private load(from: string, to: string, except?: string): void {
    const { db, days } = this.held!;
    const unordered = new Set<HeldRequest[]>();
    for (const row of statementsFor(db).inWindow.iterate(from, to) as Iterable<Row>) {
      if (row.day === except) continue;
      let list = days.get(row.day);
      if (!list) { list = []; days.set(row.day, list); }
      if (list.length && list.at(-1)!.id > row.id) unordered.add(list);
      list.push(this.decode(row));
    }
    for (const list of unordered) list.sort(byId);
  }

  /** False when the log can't say what changed. */
  private refresh(db: Db): boolean {
    const changed = this.cursor.take(db);
    if (!changed) return false;
    if (!changed.length) return true;
    const { from, to, days } = this.held!;
    const ids = new Set(changed), touched = new Set<string>();
    for (const [day, list] of days) {
      const kept = list.filter((r) => !ids.has(r.id));
      if (kept.length !== list.length) days.set(day, kept);
    }
    for (const row of statementsFor(db).byIds.all(JSON.stringify(changed)) as Row[]) {
      if (row.day < from || row.day > to) continue;
      const list = days.get(row.day);
      if (list) list.push(this.decode(row)); else days.set(row.day, [this.decode(row)]);
      touched.add(row.day);
    }
    for (const day of touched) days.get(day)!.sort(byId);
    return true;
  }

  private decode({ id, day, event }: Row): HeldRequest {
    const r = JSON.parse(event) as ActivityEvent;
    const timing = r.outputTiming;
    // One literal, so every held request shares a compact layout.
    const e: RequestFacts = {
      at: r.at, source: this.intern(r.source), provider: this.intern(r.provider), model: this.intern(r.model), effectiveModel: this.intern(r.effectiveModel),
      reasoningEffort: this.intern(r.reasoningEffort), authIndex: this.intern(r.authIndex), client: this.intern(r.client), sessionId: this.intern(r.sessionId),
      clientVersion: this.intern(r.clientVersion), settingsHash: this.intern(r.settingsHash), stream: r.stream, failed: r.failed, statusCode: r.statusCode,
      error: this.intern(r.error), latencyMs: r.latencyMs, ttftMs: r.ttftMs, inputTokens: r.inputTokens, outputTokens: r.outputTokens,
      cachedTokens: r.cachedTokens, cacheWriteTokens: r.cacheWriteTokens, cacheWrite1hTokens: r.cacheWrite1hTokens, cacheWriteLongTokens: r.cacheWriteLongTokens,
      thinkingTokens: r.thinkingTokens, tier: this.intern(r.tier), upstreamTransport: this.intern(r.upstreamTransport),
      outputTiming: timing && { sampleTokens: timing.sampleTokens, sampleMs: timing.sampleMs },
    };
    return new HeldRequest(id, day, e);
  }

  private intern<T>(value: T): T {
    if (typeof value !== 'string' || value.length <= SHARED_LENGTH) return value;
    const known = this.strings.get(value);
    if (known !== undefined) return known as T;
    this.strings.set(value, value);
    return value;
  }
}
