import { queryDrift, storeCanaryResults, queryCanaryResults } from './driftStore';
import type { DriftQuery } from '@shared/drift';
import { queryRateLimitHealth } from './rateLimitHealth';
import type { RateLimitHealthReport } from '@shared/rateLimitHealth';
import { loadContext, listContexts, saveContext, type ContextSnapshot } from './thinkingContextStore';
import { prepareTest } from './thinkingTestPlan';
import type { TestPlanRequest, ThinkingTest } from '@shared/thinkingTest';
import { settingKey } from '@shared/thinking';
import type { CanaryResult } from '@shared/canary';
import type { ArchiveMigrationState } from '@shared/ipc';
import { activityPriceSnapshot } from './activityReprice';
import { installCatalogPrices, type CatalogPrices } from '@shared/modelPrices';
import { backfillLegacyUsage } from './legacyUsage';
import { ARCHIVE_CLEAR_SQL, ArchiveStore, readArchiveStatus } from './archiveStore';
import { pruneSentCdcChunks } from './clickhouseCdc';
import { ClickHouseStore } from './clickhouseStore';
import type { MirrorRecord } from './clickhouseRecords';
import type { ClickHouseConfig } from '@shared/clickhouse';
import { diagnosticSnapshot } from './diagnosticSnapshot';
import type { ArchivePolicy, ArchiveStatus, CapturePage } from '@shared/archive';
import type { ArchiveExportOptions } from '@shared/archiveExport';
import { ArchiveExporter } from './archiveExport';
import type { TraceQuery, TraceAttemptQuery } from '@shared/sessionTrace';
import { TraceStore } from './traceStore';
import { EvalCaseStore } from './evalCaseStore';
import type { EvalAnnotation } from '@shared/evalCase';
import { exportActivityEvents } from './activityTransfer';
import { thinkingActivity, type OfferedModel } from './activityThinking';
import { RetainedTurns } from './retainedTurns';
import { RetainedRequests } from './retainedRequests';
import { unloggedDelete } from './activityChanges';
import type { ThinkingQuery } from '@shared/thinking';
import { compareActivity } from './activityCompare';
import { sessionSetReport } from './sessionUsage';
import { wasteActivity } from './activityWaste';
import { planMeasurements, type PlanHistory } from './planMeasurements';
import type { PlanAccounts } from './planAccounts';
import type { OlderRead } from '@shared/activityOlder';
import { estimateQuotaWindows, type QuotaContext } from './quotaValue';
import type { CompareQuery } from '@shared/activityCompare';
import type { QuotaWindowSummary } from '@shared/quotaValue';
import type { WasteQuery } from '@shared/activityWaste';
export { oldestKeptDay, lastDays } from './activityTransfer';
import type { ImportedEvent } from './clientLogImport';
import { clientLogKey, type ClientLogProvider } from './clientLogPaths';
import { emptyDecodeCounts, localDay } from '@shared/activityCounts';
import { EVERY_REQUEST, type ActivityScope } from '@shared/activityScope';
import type { ActivityBucket, ActivityBucketSnapshot, ActivityDaySummary, ActivityDayTotal, ActivityEvent, ActivityPage, ActivityPageQuery, ProxyCoverage, StoredActivityEvent } from '@shared/types';
import { durableTransaction, importLegacyFiles, openActivityDb, openKeyed, type Db } from './activityDb';
import { databaseSpace, type DatabaseSpace } from './activityCompaction';
import { rememberUsage, type AccountedActivityEvent } from './usageLedger';
import { toStored, type RequestRow } from './activityRequestRow';
import { proxyCoverage, requestDay, requestDays, requestDaySummaries, requestPage } from './activityRequestReads';
import { ActivityRequestWriter } from './activityRequestWriter';
import { ActivityTotalsCache } from './activityTotalsCache';
import { requestVacuum } from './freelistVacuum';
import { PRUNING_BEFORE_KEY, pruningBefore } from './requestPrune';
export { scopeClause } from './activityRequestReads';

/**
 * Every request in the encrypted database (activityDb.ts), kept for the "Keep requests for" setting,
 * plus hourly totals that are kept until cleared.
 */
export interface ActivityConfig { activityDb: string; legacyActivityDir: string; databaseKey: string; retentionDays: number; readonly?: boolean }

const SESSION_ID_SQL = "json_extract(event,'$.sessionId')";
const MS_PER_DAY = 86_400_000;

export function clickhouseSessionsQuery(sinceMs: number | null) {
  const active = sinceMs !== null;
  // Aggregating the group key lets SQLite read it from the expression index.
  const sql = `SELECT min(${SESSION_ID_SQL}) AS sessionId, min(json_extract(event,'$.at')) AS at
    FROM requests INDEXED BY requests_trace_session
    WHERE ${SESSION_ID_SQL} IS NOT NULL
    ${active ? 'AND id IN (SELECT id FROM requests WHERE day >= ?)' : ''}
    GROUP BY ${SESSION_ID_SQL}`;
  return { sql, args: active ? [localDay(sinceMs)] : [] };
}

export class ActivityLog {
  readonly retainedTurns = new RetainedTurns();
  contextSave(id: string, operation: string, snapshot: ContextSnapshot) { saveContext(this.db, id, operation, snapshot); }
  contextList() { return listContexts(this.db); }
  contextLoad(id: string, revision: number) { return loadContext(this.db, id, revision); }
  contextDelete(id: string) { this.db.prepare('DELETE FROM thinking_context_cases WHERE id = ?').run(id); }
  thinkingTestPrepare(req: TestPlanRequest) { return prepareTest(this.db, this.archive, req, this.retainedTurns); }
  thinkingTestSave(test: ThinkingTest): void { this.db.prepare('INSERT OR REPLACE INTO thinking_test_runs VALUES (?,?,?)').run(test.id, settingKey(test.setting), JSON.stringify(test)); }
  thinkingTests(): Record<string, ThinkingTest> {
    const rows = this.db.prepare(`SELECT setting_key, test FROM (
      SELECT setting_key, test, row_number() OVER (PARTITION BY setting_key ORDER BY json_extract(test,'$.startedAt') DESC) AS rank
      FROM thinking_test_runs
    ) WHERE rank = 1`).all() as { setting_key: string; test: string }[];
    return Object.fromEntries(rows.map((r) => [r.setting_key, JSON.parse(r.test)]));
  }
  private requests = new RetainedRequests();
  driftQuery(q: DriftQuery) { return this.db.transaction(() => queryDrift(this.db, q, this.requests))(); }
  health(scope: ActivityScope): RateLimitHealthReport { return queryRateLimitHealth(this.db, scope, Date.now(), this.requests); }
  canaryLastRunAt(): string | null {
    return (this.db.prepare("SELECT max(json_extract(result, '$.at')) AS at FROM canary_results").get() as { at: string | null }).at;
  }
  canaryAnchor(): string | null {
    return (this.db.prepare("SELECT value FROM meta WHERE key = 'canary-anchor'").get() as { value: string } | undefined)?.value ?? null;
  }
  setCanaryAnchor(at: string | null): void {
    if (at) this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('canary-anchor', ?)").run(at);
    else this.db.prepare("DELETE FROM meta WHERE key = 'canary-anchor'").run();
  }
  canarySave(results: CanaryResult[]) { storeCanaryResults(this.db, results); }
  canaryResults(q: { from: string; to: string }) { return queryCanaryResults(this.db, q); }
  private get cases() { return new EvalCaseStore(this.db, this.archive); }
  saveReplay(outcome: import('@shared/evalCase').ReplaySummary) {
    this.db.prepare(`INSERT OR IGNORE INTO eval_replays SELECT ?,?,? WHERE EXISTS
      (SELECT 1 FROM eval_cases WHERE id=? AND revision=?)`).run(outcome.id, outcome.at, JSON.stringify(outcome), outcome.caseId, outcome.revision);
  }
  evalList() { return this.cases.list(); }
  evalGet(id: string, revision?: number) { return this.cases.get(id, revision); }
  evalCreate(operation: string, traceId: string, annotation: EvalAnnotation, bodies: boolean) { return this.cases.create(operation, traceId, annotation, bodies); }
  evalRevise(operation: string, id: string, revision: number, annotation: EvalAnnotation) { return this.cases.revise(operation, id, revision, annotation); }
  evalDelete(id: string): void { this.cases.delete(id); }
  evalExport(id: string, revision: number, bodies: boolean) { return this.cases.export(id, revision, bodies); }
  evalImport(file: string) { return this.cases.importFile(file); }
  private exportStartupWarning: string | null = null;
  archiveExportStartupError(message: string): void { this.exportStartupWarning = message; }
  private exporter: ArchiveExporter | null = null;
  private get exports() { return this.exporter ??= new ArchiveExporter(this.db, () => this.archive); }
  archiveExportReset(): void { this.exports.cancelCurrent(); }
  archiveExportPrepare(options: ArchiveExportOptions) { return this.exports.prepare(options); }
  archiveExportStatus(id: string) { return this.exports.status(id); }
  archiveExportStart(id: string, destination: string) { return this.exports.start(id, destination); }
  archiveExportCancel(id: string) { return this.exports.cancel(id); }
  async archiveExportDispose(): Promise<void> { await this.exporter?.dispose(); }
  private archiveStore: ArchiveStore | null = null;
  private get archive(): ArchiveStore { return this.archiveStore ??= new ArchiveStore(this.db, { append: (fact) => new ClickHouseStore(this.db, () => this.archiveStore!).append(fact), rawWireEnabled: () => this.clickhouse.rawWireEnabled(), cdcWireEnabled: () => this.clickhouse.cdcWireEnabled(), cdcExportMode: () => this.clickhouse.cdcExportMode() }, this.migrationProgress); }
  archiveObserve(e: ActivityEvent): void { this.archive.observe(e); }
  archiveIngest(page: CapturePage): void { this.archive.ingest(page); }
  archiveIngestBatch(pages: CapturePage[]): void { this.archive.ingestBatch(pages); }
  archiveDetail(traceId: string) { return this.archive.detail(traceId); }
  archivePrune(): void { this.archive.prune(); }
  /** Runs bounded archive pruning in yielding steps so startup and hourly maintenance never block the worker. */
  archivePruneBackground(force = false): Promise<void> { return this.archive.requestPrune(undefined, force); }
  /** Reclaims existing freelist pages in bounded yielding steps. */
  vacuumFreelist(): Promise<void> { return requestVacuum(this.db); }
  databaseSpace(): DatabaseSpace { return databaseSpace(this.db); }
  archiveStatus() { this.archive.pruneBounded(); return { ...this.archive.status(), exportWarning: this.archiveExportWarning() }; }
  /** Capture polling's read; pruning is throttled to once per interval. */
  archiveSyncState() { this.archive.pruneBounded(); return this.archive.syncState(); }
  /** Read-only: the WAL reader answers it without constructing the archive store. */
  archiveStorage(): ArchiveStatus { return readArchiveStatus(this.db); }
  archiveExportWarning(): string | null { return this.exporter ? this.exporter.cleanupWarning : this.exportStartupWarning; }
  archivePolicy(policy: ArchivePolicy) { return this.archive.setPolicy(policy); }
  archiveClear(): void { this.exporter?.cancelCurrent(); this.archive.clear(); }
  archiveClearAcknowledged(): void { this.archive.clearAcknowledged(); }
  private get clickhouse(): ClickHouseStore { return new ClickHouseStore(this.db, () => this.archive); }
  clickhouseCdcPrune(): Generator<void> {
    const { policy } = this.archive.captureWindow();
    const cutoff = new Date(Date.now() - policy.retentionDays * MS_PER_DAY).toISOString();
    return pruneSentCdcChunks(this.db, cutoff);
  }
  clickhouseStatus() { return this.clickhouse.status(); }
  clickhouseConfigure(c: ClickHouseConfig): void { this.clickhouse.configure(c); }
  clickhousePrepare() { return this.clickhouse.prepare(); }
  clickhouseAcknowledge(token: string, destination: string): void { this.clickhouse.acknowledge(token, destination); }
  clickhouseFail(token: string, now: number, error: string): void { this.clickhouse.fail(token, now, error); }
  clickhouseRetry(): void { this.clickhouse.retry(); }
  clickhouseClear(): void { this.clickhouse.clear(); }
  clickhouseMirrorUsage(records: MirrorRecord[], oldestAt: string): void { this.clickhouse.mirror('usage', records, { before: oldestAt }); }
  clickhouseMirrorTitles(records: MirrorRecord[], complete: boolean): void { this.clickhouse.mirror('titles', records, complete ? {} : null); }
  /** Sessions in retained requests, optionally only those active since a time, with their first request time. */
  clickhouseSessions(sinceMs: number | null): { sessionId: string; at: string }[] {
    const { sql, args } = clickhouseSessionsQuery(sinceMs);
    return this.db.prepare(sql).all(...args) as { sessionId: string; at: string }[];
  }
  clickhouseExportsTitles(): boolean { const c = this.clickhouse.config(); return c.enabled && c.stores.titles; }
  diagnosticSnapshot(traceId: string, includeBodies: boolean) { return diagnosticSnapshot(this.db, this.archive, traceId, includeBodies === true); }
  traceQuery(q: TraceQuery) { return new TraceStore(this.db).query(q); }
  traceAttempts(q: TraceAttemptQuery) { return new TraceStore(this.db).attempts(q); }
  constructor(private config: ActivityConfig, private migrationProgress?: (state: ArchiveMigrationState) => void) {}
  setRetention(days: number): Promise<void> { this.config.retentionDays = days; return this.prune(); }
  priceSnapshot(): string | null { return activityPriceSnapshot(this.db); }
  pricesChanged(): void { this.retainedTurns.clear(); this.requests.clear(); this.totalsCache.invalidate(); this.revision += 1; }
  setPrices(prices: CatalogPrices): void { installCatalogPrices(prices); this.pricesChanged(); }
  revision = 0;
  private conn: Db | null = null;
  private totalsCache = new ActivityTotalsCache(() => this.db);
  private writer = new ActivityRequestWriter(() => this.db, () => this.config.retentionDays, this.totalsCache,
    () => { this.revision += 1; }, () => void this.prune());

  resolveAccount(provider: ClientLogProvider, email: string): string | null { return this.writer.resolveAccount(provider, email); }

  /** Backfills `parentSessionId` and `sessionKind: 'subagent'` onto retained rows whose parent link arrived late. */
  relinkParents(parents: ReadonlyMap<string, string>): boolean { return this.writer.relinkParents(parents); }
  /** Updates known email→authIndex pairs, persists ClickHouse account links, and backfills unattributed local Antigravity sessions. */
  setAccountMap(accounts: Record<string, string>, links?: PlanAccounts): Promise<boolean> {
    return this.writer.setAccountMap(accounts, (email) => this.resolveAccount('antigravity', email), links);
  }

  /** Opens on first use, after secrets load. */
  get db(): Db {
    if (!this.conn) {
      if (this.config.readonly) {
        this.conn = openKeyed(this.config.activityDb, this.config.databaseKey, { readonly: true });
        return this.conn;
      }
      this.conn = openActivityDb(this.config.activityDb, this.config.databaseKey);
      importLegacyFiles(this.conn, this.config.legacyActivityDir);
      if (!this.conn.prepare("SELECT 1 FROM meta WHERE key = 'usage-ledger-seeded'").get()) {
        this.conn.transaction(() => {
          for (const r of this.conn!.prepare('SELECT id, day, event FROM requests').all() as (RequestRow & { day: string })[]) {
            const e = toStored(r);
            // Old totals did not count timings; seeding identities must not manufacture subtraction samples.
            rememberUsage(this.conn!, { ...e, latencyCount: 0, latencySumMs: 0, ttftCount: 0, ttftSumMs: 0,
              ...emptyDecodeCounts() }, r.id, null, r.day);
          }
          this.conn!.prepare("INSERT INTO meta VALUES ('usage-ledger-seeded', '1')").run();
        })();
      }
      backfillLegacyUsage(this.conn);
    }
    return this.conn;
  }

  checkpoint(file: string): string | undefined { return this.writer.checkpoint(file); }
  importBatch(file: string, state: string, events: ImportedEvent[]): boolean {
    return this.importEvents(events, { file: clientLogKey(file), state });
  }
  importEvents(events: (AccountedActivityEvent & Pick<ImportedEvent, 'refill'>)[], checkpoint?: { file: string; state: string }): boolean {
    return this.writer.importEvents(events, checkpoint);
  }
  exportEvents(): Generator<AccountedActivityEvent> { return exportActivityEvents(this.db); }

  get lastAppendBuckets(): readonly ActivityBucket[] { return this.writer.lastAppendBuckets; }
  get lastAppendWatermark(): number { return this.writer.lastAppendWatermark; }
  append(event: AccountedActivityEvent): StoredActivityEvent | null { return this.writer.append(event); }

  /** Keep the row ID for reconciliation, but never forward an expired request to live views. */
  appendForStream(event: AccountedActivityEvent): StoredActivityEvent | null {
    const stored = this.append(event);
    const cutoff = pruningBefore(this.db);
    return stored && cutoff && localDay(Date.parse(stored.at)) < cutoff ? null : stored;
  }

  /** Commits every append in `work` at once. Each keeps its own savepoint, so one that fails leaves the others in place. */
  appendTogether<T>(work: () => T): T {
    const { db } = this;
    // Opened first: its migration needs a durable transaction of its own.
    void this.archive;
    try { return db.transaction(work).immediate(); }
    catch (e) { this.writer.forgetAppends(); throw e; }
  }

  page(query: ActivityPageQuery): ActivityPage { return requestPage(() => this.db, query); }

  /** Each day with stored requests in `scope`, newest first; cost comes from the day's totals. */
  daySummaries(rawScope: ActivityScope = EVERY_REQUEST): ActivityDaySummary[] { return requestDaySummaries(() => this.db, () => this.totalsList(), rawScope); }

  /** Days with stored requests, newest first. */
  days(): string[] { return requestDays(this.db); }

  /** All of one day's requests in `scope`, newest first. */
  day(day: string, failedOnly = false, scope: ActivityScope = EVERY_REQUEST): StoredActivityEvent[] { return requestDay(() => this.db, day, failedOnly, scope); }

  /**
   * Coverage starts at the first proxy record carrying a session or response ID; earlier client-log rows are excluded.
   */
  coverage(): ProxyCoverage { return proxyCoverage(this.db); }

  /** Thinking costs and alternatives from retained turns; null for a malformed query. */
  thinking(q: ThinkingQuery, models: OfferedModel[]) { return thinkingActivity(this.db, q, models, this.retainedTurns); }
  /** Combination cards and Compare table for the Overview; null for a malformed query. */
  compare(q: CompareQuery, quota?: QuotaContext) { return this.retainedTurns.snapshot(this.db, (turns) => compareActivity(this.db, this.totalsCache.load().values(), q, Date.now(), quota, turns)); }
  planMeasurements(
    quota: QuotaContext,
    accounts: PlanAccounts,
    history: OlderRead<PlanHistory>,
    aliases?: Readonly<Record<string, string>>,
    ambiguousKeys?: Readonly<Record<string, readonly string[]>>,
  ) {
    return this.db.transaction(() => planMeasurements(this.db, quota, accounts, history, aliases, ambiguousKeys))();
  }
  planWindows(quota: QuotaContext): QuotaWindowSummary[] {
    if (!quota.samples.length || !quota.credentials.length) return [];
    return this.db.transaction(() => estimateQuotaWindows(this.db, quota))();
  }
  /** Usage of a session set and its descendants (#293); null for a malformed query. */
  sessionUsage(q: unknown, quota?: QuotaContext) { return this.db.transaction(() => sessionSetReport(this.db, q, Date.now(), quota))(); }
  /** Prompt bloat, cost anatomy, cold cache misses and top burn sessions for Activity → Waste. */
  waste(q: WasteQuery) { return this.db.transaction(() => wasteActivity(this.db, q, Date.now(), this.requests))(); }

  totalsList(): ActivityDayTotal[] { return this.totalsCache.totalsList(); }

  /** First local day held by each Activity store. Runs on the writer worker so live `setRetention` updates apply immediately. */
  activityOlderBoundaries() {
    const sourceId = (this.db.prepare('SELECT source_id FROM clickhouse_export').get() as { source_id: string } | undefined)?.source_id ?? '';
    return { ...this.totalsCache.activityOlderBoundaries(this.config.retentionDays), sourceId };
  }

  /** Totals for the latest `days` local days; null returns all. */
  buckets(days: number | null): ActivityBucket[] { return this.totalsCache.buckets(days); }

  /** Both ranges use one clock and share bucket objects from the same totals. */
  bucketSnapshot(days: number | null, includeHeld = true): ActivityBucketSnapshot { return this.totalsCache.bucketSnapshot(days, includeHeld); }

  /** Hides requests outside the retention setting now; resolves once bounded steps delete them. Their totals stay. */
  prune(): Promise<void> { return this.writer.prune(); }

  clear(): void {
    this.exporter?.cancelCurrent();
    this.retainedTurns.clear();
    durableTransaction(this.db, () => {
      unloggedDelete(this.db, () => this.db.exec(`DELETE FROM thinking_context_cases; DELETE FROM thinking_test_runs; DELETE FROM request_settings; DELETE FROM canary_results; DELETE FROM requests; DELETE FROM activity_totals; DELETE FROM usage_identities; DELETE FROM meta WHERE key IN ('first-matchable-proxy', '${PRUNING_BEFORE_KEY}');`));
      this.db.exec(ARCHIVE_CLEAR_SQL);
      this.db.exec('DELETE FROM eval_cases; DELETE FROM eval_replays; DELETE FROM archive_pins; DELETE FROM archive_pieces WHERE thread_id IS NULL OR thread_id NOT IN (SELECT id FROM archive_threads)');
      this.totalsCache.bumpBucketWatermark();
    });
    this.totalsCache.clear();
    this.writer.clearRelinks();
    void requestVacuum(this.db);
  }

  /** Drops the caches too: the next open may find another file (set aside, or imported). */
  close(): void {
    this.exporter?.cancelCurrent(); this.exporter = null;
    this.exportStartupWarning = null;
    this.retainedTurns.clear(); this.requests.clear();
    this.conn?.close();
    this.conn = null;
    this.archiveStore = null;
    this.totalsCache.invalidate();
    this.writer.close();
  }
}
