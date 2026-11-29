import { queryDrift, storeCanaryResults, queryCanaryResults } from './driftStore';
import type { DriftQuery } from '@shared/drift';
import { queryRateLimitHealth } from './rateLimitHealth';
import type { RateLimitHealthReport } from '@shared/rateLimitHealth';
import { prepareTest } from './thinkingTestPlan';
import type { TestPlanRequest, ThinkingTest } from '@shared/thinkingTest';
import { settingKey } from '@shared/thinking';
import type { CanaryResult } from '@shared/canary';
import type { ArchiveMigrationState } from '@shared/ipc';
import { activityPriceSnapshot, invalidateActivityPrices } from './activityReprice';
import { installCatalogPrices, type CatalogPrices } from '@shared/modelPrices';
import { backfillLegacyUsage, matchLegacyUsage } from './legacyUsage';
import { ARCHIVE_CLEAR_SQL, ArchiveStore } from './archiveStore';
import { ClickHouseStore } from './clickhouseStore';
import type { MirrorRecord } from './clickhouseRecords';
import type { ClickHouseConfig } from '@shared/clickhouse';
import { diagnosticSnapshot } from './diagnosticSnapshot';
import type { ArchivePolicy, CapturePage } from '@shared/archive';
import type { ArchiveExportOptions } from '@shared/archiveExport';
import { ArchiveExporter } from './archiveExport';
import type { TraceQuery, TraceAttemptQuery } from '@shared/sessionTrace';
import { TraceStore } from './traceStore';
import { EvalCaseStore } from './evalCaseStore';
import type { EvalAnnotation } from '@shared/evalCase';
import { exportActivityEvents, oldestKeptDay, lastDays, preserveImportedCost } from './activityTransfer';
import { thinkingActivity, type OfferedModel } from './activityThinking';
import { RetainedTurns } from './retainedTurns';
import type { ThinkingQuery } from '@shared/thinking';
import { compareActivity } from './activityCompare';
import { sessionSetReport } from './sessionUsage';
import { wasteActivity } from './activityWaste';
import type { QuotaContext } from './quotaValue';
import type { CompareQuery } from '@shared/activityCompare';
import type { WasteQuery } from '@shared/activityWaste';
export { oldestKeptDay, lastDays } from './activityTransfer';
import { antigravityLogContext, antigravityOAuthTokenPath, clientLogKey, type ClientLogProvider } from './clientLogPaths';
import { readAntigravityOAuthEmail } from './clientLogSync';
import { connectionStatements } from './connectionStatements';
import { localDay } from '@shared/activityCounts';
import { normalizeTransport } from '@shared/activityTransport';
import { EVERY_REQUEST, inScope, normalizeScope, type ActivityScope } from '@shared/activityScope';
import {
  ACTIVITY_PAGE_SIZE, RHYTHM_LOOKBACK_DAYS, type ActivityBucket, type ActivityBucketSnapshot, type ActivityDaySummary, type ActivityDayTotal, type ActivityEvent, type ActivityPage, type ActivityPageQuery, type ProxyCoverage, type StoredActivityEvent,
} from '@shared/types';
import { ACCOUNT_KEY_SQL, CLIENT_KEY_SQL, CONVERSATION_KEY_SQL, DAY_KEY, durableTransaction, importLegacyFiles, openActivityDb, openKeyed, SOURCE_KEY_SQL, type Db } from './activityDb';
import { addToTotals, dailyTotals, readTotals, storedTotalKey, toBucket, type ActivityTotal } from './activityTotals';
import { identityKey, reconcileUsage, relabelIdentities, rememberUsage, type AccountedActivityEvent, type IdentityRow } from './usageLedger';
import { toStored, type RequestRow } from './activityRequestRow';

const conversationKey = (e: ActivityEvent) => `${e.sessionId}|${e.model}`;
const statementsFor = connectionStatements({
  saveSettings: 'INSERT OR IGNORE INTO request_settings VALUES (?, ?, ?)',
  checkpoint: 'SELECT state FROM client_log_checkpoints WHERE path = ?',
  changes: 'SELECT total_changes() AS n',
  prune: 'DELETE FROM requests WHERE day < ?',
  saveCheckpoint: 'INSERT OR REPLACE INTO client_log_checkpoints VALUES (?, ?)',
  storedRequest: 'SELECT id, event FROM requests WHERE id = (SELECT row_id FROM usage_identities WHERE key = ?)',
  identity: 'SELECT 1 FROM usage_identities WHERE key = ?',
  saveTotal: 'INSERT OR REPLACE INTO activity_totals (key, total) VALUES (?, ?)',
  insertRequest: 'INSERT INTO requests (day, failed, event) VALUES (?, ?, ?)',
  linkIdentity: 'UPDATE usage_identities SET row_id = ? WHERE key = ?',
  identityRow: 'SELECT row_id FROM usage_identities WHERE key = ?',
  readWatermark: "SELECT CAST(value AS INTEGER) AS v FROM meta WHERE key = 'bucket-watermark'",
  saveWatermark: "INSERT OR REPLACE INTO meta (key, value) VALUES ('bucket-watermark', ?)",
  conversation: `SELECT event FROM requests WHERE (${CONVERSATION_KEY_SQL}) = (?, ?) ORDER BY id DESC LIMIT 1`,
});

/** Renderer input arrives untyped over IPC. */
function normalizeQuery(q: Partial<ActivityPageQuery> | undefined): ActivityPageQuery | null {
  const day = q?.day ?? null;
  const before = q?.before ?? null;
  if (day !== null && (typeof day !== 'string' || !DAY_KEY.test(day))) return null;
  if (before !== null && !Number.isSafeInteger(before)) return null;
  return { day, failedOnly: q?.failedOnly === true, scope: normalizeScope(q?.scope), before };
}

/** SQL condition limiting requests to `scope`'s accounts and clients; null when every request is in scope. */
export function scopeClause(scope: ActivityScope): { sql: string; params: string[] } | null {
  const parts: string[] = scope.source === 'proxy' ? [`${SOURCE_KEY_SQL} = 'proxy'`] : [];
  const params: string[] = [];
  for (const [keySql, keys] of [[ACCOUNT_KEY_SQL, scope.accounts], [CLIENT_KEY_SQL, scope.clients], ["coalesce(json_extract(event, '$.reasoningEffort'), '')", scope.efforts ?? null]] as const) {
    if (keys === null) continue;
    parts.push(`${keySql} IN (${keys.map(() => '?').join(', ')})`);
    params.push(...keys);
  }
  return parts.length ? { sql: parts.join(' AND '), params } : null;
}

/**
 * Every request in the encrypted database (activityDb.ts), kept for the "Keep requests for" setting,
 * plus hourly totals that are kept until cleared.
 */
export interface ActivityConfig { activityDb: string; legacyActivityDir: string; databaseKey: string; retentionDays: number; readonly?: boolean }
interface ImportBatch {
  totals?: Map<string, ActivityTotal>;
  dirty: Map<string, ActivityTotal>;
  mutations: number;
}
export class ActivityLog {
  private retainedTurns = new RetainedTurns();
  thinkingTestPrepare(req: TestPlanRequest) { return prepareTest(this.db, this.archive, req, this.retainedTurns); }
  thinkingTestSave(test: ThinkingTest): void { this.db.prepare('INSERT OR REPLACE INTO thinking_test_runs VALUES (?,?,?)').run(test.id, settingKey(test.setting), JSON.stringify(test)); }
  thinkingTests(): Record<string, ThinkingTest> {
    const rows = this.db.prepare(`SELECT setting_key, test FROM (
      SELECT setting_key, test, row_number() OVER (PARTITION BY setting_key ORDER BY json_extract(test,'$.startedAt') DESC) AS rank
      FROM thinking_test_runs
    ) WHERE rank = 1`).all() as { setting_key: string; test: string }[];
    return Object.fromEntries(rows.map((r) => [r.setting_key, JSON.parse(r.test)]));
  }
  driftQuery(q: DriftQuery) { return queryDrift(this.db, q); }
  health(scope: ActivityScope): RateLimitHealthReport { return queryRateLimitHealth(this.db, scope); }
  canaryLastRunAt(): string | null {
    return (this.db.prepare("SELECT max(json_extract(result, '$.at')) AS at FROM canary_results").get() as { at: string | null }).at;
  }
  canarySave(results: CanaryResult[]) { storeCanaryResults(this.db, results); }
  canaryResults(q: { from: string; to: string }) { return queryCanaryResults(this.db, q); }
  private get cases() { return new EvalCaseStore(this.db, this.archive); }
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
  private get exports() { return this.exporter ??= new ArchiveExporter(this.db, this.archive); }
  archiveExportReset(): void { this.exports.cancelCurrent(); }
  archiveExportPrepare(options: ArchiveExportOptions) { return this.exports.prepare(options); }
  archiveExportStatus(id: string) { return this.exports.status(id); }
  archiveExportStart(id: string, destination: string) { return this.exports.start(id, destination); }
  archiveExportCancel(id: string) { return this.exports.cancel(id); }
  async archiveExportDispose(): Promise<void> { await this.exporter?.dispose(); }
  private archiveStore: ArchiveStore | null = null;
  private get archive(): ArchiveStore { return this.archiveStore ??= new ArchiveStore(this.db, { append: (fact) => new ClickHouseStore(this.db, this.archiveStore!).append(fact), rawWireEnabled: () => this.clickhouse.rawWireEnabled(), cdcWireEnabled: () => this.clickhouse.cdcWireEnabled(), cdcExportMode: () => this.clickhouse.cdcExportMode() }, this.migrationProgress); }
  archiveObserve(e: ActivityEvent): void { this.archive.observe(e); }
  archiveIngest(page: CapturePage): void { this.archive.ingest(page); }
  archiveIngestBatch(pages: CapturePage[]): void { this.archive.ingestBatch(pages); }
  archiveDetail(traceId: string) { return this.archive.detail(traceId); }
  archivePrune(): void { this.archive.prune(); }
  archiveStatus() { this.archive.prune(); return { ...this.archive.status(), exportWarning: this.exporter ? this.exporter.cleanupWarning : this.exportStartupWarning }; }
  archivePolicy(policy: ArchivePolicy) { return this.archive.setPolicy(policy); }
  archiveClear(): void { this.exporter?.cancelCurrent(); this.archive.clear(); }
  archiveClearAcknowledged(): void { this.archive.clearAcknowledged(); }
  private get clickhouse(): ClickHouseStore { return new ClickHouseStore(this.db, this.archive); }
  clickhouseStatus() { return this.clickhouse.status(); }
  clickhouseConfigure(c: ClickHouseConfig): void { this.clickhouse.configure(c); }
  clickhousePrepare() { return this.clickhouse.prepare(); }
  clickhouseAcknowledge(token: string, destination: string): void { this.clickhouse.acknowledge(token, destination); }
  clickhouseFail(token: string, now: number, error: string): void { this.clickhouse.fail(token, now, error); }
  clickhouseRetry(): void { this.clickhouse.retry(); }
  clickhouseClear(): void { this.clickhouse.clear(); }
  clickhouseMirrorUsage(records: MirrorRecord[], oldestAt: string): void { this.clickhouse.mirror('usage', records, { before: oldestAt }); }
  clickhouseMirrorTitles(records: MirrorRecord[], complete: boolean): void { this.clickhouse.mirror('titles', records, complete ? { notPushed: true } : null); }
  /** Sessions in retained requests, optionally only those active since a time, with their first request time. */
  clickhouseSessions(sinceMs: number | null): { sessionId: string; at: string }[] {
    return this.db.prepare(`SELECT json_extract(event,'$.sessionId') AS sessionId, min(json_extract(event,'$.at')) AS at FROM requests
      WHERE day>=? AND json_extract(event,'$.sessionId') IS NOT NULL GROUP BY 1`).all(sinceMs === null ? '' : localDay(sinceMs)) as { sessionId: string; at: string }[];
  }
  clickhouseExportsTitles(): boolean { const c = this.clickhouse.config(); return c.enabled && c.stores.titles; }
  diagnosticSnapshot(traceId: string, includeBodies: boolean) { return diagnosticSnapshot(this.db, this.archive, traceId, includeBodies === true); }
  traceQuery(q: TraceQuery) { return new TraceStore(this.db).query(q); }
  traceAttempts(q: TraceAttemptQuery) { return new TraceStore(this.db).attempts(q); }
  constructor(private config: ActivityConfig, private migrationProgress?: (state: ArchiveMigrationState) => void) {}
  setRetention(days: number): void { this.config.retentionDays = days; this.prune(); }
  priceSnapshot(): string | null { return activityPriceSnapshot(this.db); }
  pricesChanged(): void { this.totals = null; this.revision += 1; }
  setPrices(prices: CatalogPrices): void { installCatalogPrices(prices); this.pricesChanged(); }
  revision = 0;
  private totalsVersion: number | undefined;
  private conn: Db | null = null;
  /** Mirror of `activity_totals`; null until first read. */
  private totals: Map<string, ActivityTotal> | null = null;
  private prunedOn = '';
  /** This worker is the sole checkpoint writer; retain reads until the connection closes. */
  private checkpoints = new Map<string, string | undefined>();
  /** Latest account per conversation and model (conversationKey), filled from the database on first sight. */
  private conversationAccounts = new Map<string, string | null>();
  /** Maps `provider:email` (lowercased) to proxy credential `authIndex` for local-log attribution. */
  private accounts = new Map<string, string>();
  /** Child→parent links discovered from summary DBs; applied on append and backfilled once per new link. */
  private knownParents = new Map<string, string>();

  resolveAccount(provider: ClientLogProvider, email: string): string | null {
    return this.accounts.get(`${provider}:${email.trim().toLowerCase()}`) ?? null;
  }

  /** Backfills `parentSessionId` and `sessionKind: 'subagent'` onto retained rows whose parent link arrived late. */
  relinkParents(parents: ReadonlyMap<string, string>): boolean {
    const pending: [string, string][] = [];
    for (const [child, parent] of parents) {
      if (child && parent && child !== parent && this.knownParents.get(child) !== parent) pending.push([child, parent]);
    }
    if (!pending.length) return false;
    const byChild = new Map(pending);
    const ids = JSON.stringify([...byChild.keys()]);
    const changed = this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT id, event FROM requests WHERE json_extract(event, '$.sessionId') IN (SELECT value FROM json_each(?)) AND json_extract(event, '$.parentSessionId') IS NULL`).all(ids) as RequestRow[];
      if (!rows.length) return false;
      const update = this.db.prepare('UPDATE requests SET event = ? WHERE id = ?');
      for (const row of rows) {
        const e = JSON.parse(row.event) as Record<string, unknown>;
        const parent = typeof e.sessionId === 'string' ? byChild.get(e.sessionId) : undefined;
        if (!parent || parent === e.sessionId) continue;
        update.run(JSON.stringify({ ...e, parentSessionId: parent, sessionKind: 'subagent' }), row.id);
      }
      return true;
    }).immediate();
    for (const [child, parent] of pending) this.knownParents.set(child, parent);
    if (changed) this.revision += 1;
    return changed;
  }

  /** Updates known email→authIndex pairs and backfills unattributed local Antigravity sessions. */
  async setAccountMap(accounts: Record<string, string>): Promise<boolean> {
    this.accounts = new Map(Object.entries(accounts).map(([k, v]) => [k.toLowerCase(), v]));
    if (![...this.accounts.keys()].some((k) => k.startsWith('antigravity:'))) return false;
    const missing = this.db.prepare("SELECT 1 FROM requests WHERE json_extract(event, '$.provider') = 'antigravity' AND json_extract(event, '$.source') = 'client-log' AND json_extract(event, '$.authIndex') IS NULL LIMIT 1").get()
      ?? this.db.prepare("SELECT 1 FROM usage_identities WHERE provider = 'antigravity' AND source = 'client-log' AND json_extract(event, '$.authIndex') IS NULL LIMIT 1").get();
    if (!missing) return false;
    const bySession = new Map<string, string>();
    const checkpoints = this.db.prepare('SELECT path FROM client_log_checkpoints').all() as { path: string }[];
    for (const { path: file } of checkpoints) {
      const { session } = antigravityLogContext(file);
      if (!session) continue;
      const tokenPath = antigravityOAuthTokenPath(file);
      const email = tokenPath ? await readAntigravityOAuthEmail(tokenPath) : null;
      const authIndex = email ? this.resolveAccount('antigravity', email) : null;
      if (authIndex) bySession.set(`agy:${session}`, authIndex);
    }
    if (bySession.size === 0) return false;
    const changed = this.db.transaction(() => {
      let updated = false;
      const updateReq = this.db.prepare('UPDATE requests SET event = ? WHERE id = ?');
      for (const row of this.db.prepare("SELECT id, event FROM requests WHERE json_extract(event, '$.provider') = 'antigravity' AND json_extract(event, '$.source') = 'client-log' AND json_extract(event, '$.authIndex') IS NULL").all() as { id: number; event: string }[]) {
        const e = JSON.parse(row.event) as Record<string, unknown>;
        const authIndex = typeof e.sessionId === 'string' ? bySession.get(e.sessionId) : undefined;
        if (!authIndex) continue;
        updateReq.run(JSON.stringify({ ...e, authIndex }), row.id);
        updated = true;
      }
      const identityRows = this.db.prepare("SELECT * FROM usage_identities WHERE provider = 'antigravity' AND source = 'client-log' AND json_extract(event, '$.authIndex') IS NULL").all() as IdentityRow[];
      if (relabelIdentities(this.db, identityRows, (_row, e) => {
        const authIndex = typeof e.sessionId === 'string' ? bySession.get(e.sessionId) : undefined;
        return authIndex ? { authIndex } : null;
      })) updated = true;
      if (updated) this.bumpBucketWatermark();
      return updated;
    }).immediate();
    if (changed) {
      this.totals = null;
      this.conversationAccounts.clear();
      this.revision += 1;
    }
    return changed;
  }

  /** Opens on first use, after secrets load. */
  private get db(): Db {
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
              decodeCount: 0, decodeMs: 0, decodeTokens: 0 }, r.id, null, r.day);
          }
          this.conn!.prepare("INSERT INTO meta VALUES ('usage-ledger-seeded', '1')").run();
        })();
      }
      backfillLegacyUsage(this.conn);
    }
    return this.conn;
  }
  private get statements() { return statementsFor(this.db); }

  checkpoint(file: string): string | undefined {
    file = clientLogKey(file);
    if (!this.checkpoints.has(file)) this.checkpoints.set(file,
      (this.statements.checkpoint.get(file) as { state: string } | undefined)?.state);
    return this.checkpoints.get(file);
  }

  importBatch(file: string, state: string, events: ActivityEvent[]): boolean {
    return this.importEvents(events, { file: clientLogKey(file), state });
  }
  importEvents(events: AccountedActivityEvent[], checkpoint?: { file: string; state: string }): boolean {
    try {
      const { changed, pruned } = this.db.transaction(() => {
        const changes = () => (this.statements.changes.get() as { n: number }).n;
        const before = events.length ? changes() : 0;
        const batch: ImportBatch = { dirty: new Map(), mutations: 0 };
        for (const e of events) this.appendRequest(e, batch);
        for (const [key, total] of batch.dirty) this.statements.saveTotal.run(key, JSON.stringify(total));
        if (batch.mutations) {
          const watermark = this.bumpBucketWatermark(batch.mutations);
          if (this.appendedBuckets.length) this.appendedWatermark = watermark;
        }
        if (events.length && matchLegacyUsage(this.db, events.map(identityKey))) {
          this.totals = null; this.revision += 1; this.bumpBucketWatermark();
        }
        const pruned = events.length > 0 && this.statements.prune.run(oldestKeptDay(Date.now(), this.config.retentionDays)).changes > 0;
        const changed = events.length > 0 && changes() !== before;
        if (changed && events.some((e) => e.costUsd !== undefined || e.uncachedCostUsd !== undefined)) {
          invalidateActivityPrices(this.db);
        }
        if (checkpoint) this.statements.saveCheckpoint.run(checkpoint.file, checkpoint.state);
        return { changed, pruned };
      }).immediate();
      if (checkpoint) this.checkpoints.set(checkpoint.file, checkpoint.state);
      if (pruned) this.db.pragma('incremental_vacuum');
      return changed;
    } catch (e) {
      this.totals = null;
      this.conversationAccounts.clear();
      this.prunedOn = '';
      this.appendedBuckets = [];
      this.appendedWatermark = 0;
      throw e;
    }
  }
  exportEvents(): Generator<AccountedActivityEvent> { return exportActivityEvents(this.db); }

  private appendedBuckets: ActivityBucket[] = [];
  private appendedWatermark = 0;
  get lastAppendBuckets(): readonly ActivityBucket[] { return this.appendedBuckets; }
  get lastAppendWatermark(): number { return this.appendedWatermark; }

  append(event: AccountedActivityEvent): StoredActivityEvent | null {
    return this.appendRequest(event);
  }

  private appendRequest(event: AccountedActivityEvent, batch?: ImportBatch): StoredActivityEvent | null {
    this.appendedBuckets = [];
    this.appendedWatermark = 0;
    // A committed append can lose its reply in a worker crash; preserve its original movedFrom on replay.
    if (event.source !== 'client-log') {
      const existing = this.statements.storedRequest.get(identityKey(event)) as RequestRow | undefined;
      if (existing) {
        const stored = toStored(existing);
        if (stored.source === (event.source ?? 'proxy') && stored.requestId === event.requestId && stored.authIndex === event.authIndex && stored.at === event.at) return stored;
      }
      // Accounted events outlive their retained request rows; acknowledge without resurrecting details.
      if (this.statements.identity.get(identityKey(event))) return null;
    }
    const { costUsd, uncachedCostUsd, requestSettings, ...details } = event;
    if (event.settingsHash && requestSettings) this.statements.saveSettings.run(event.settingsHash, JSON.stringify(requestSettings), event.at);
    const knownParent = !event.parentSessionId && event.sessionId ? this.knownParents.get(event.sessionId) ?? null : null;
    const e = { ...details, ...normalizeTransport(event), effectiveModel: event.effectiveModel ?? null, reasoningEffort: event.reasoningEffort ?? null,
      parentSessionId: event.parentSessionId ?? knownParent, sessionKind: knownParent ? 'subagent' : event.sessionKind ?? null, latencyMs: event.source === 'client-log' ? null : event.latencyMs ?? null,
      ttftMs: event.source === 'client-log' ? null : event.ttftMs ?? null,
      source: event.source ?? 'proxy', upstreamId: event.upstreamId ?? null, movedFrom: this.movedFrom(event) };
    const accounted = { ...e, costUsd, uncachedCostUsd };
    const day = localDay(Date.parse(e.at));
    let id: number;
    try {
      const write = () => {
        const totals = batch ? batch.totals ??= this.loadTotals() : this.loadTotals();
        const merge = reconcileUsage(this.db, accounted);
        for (const key of ['upstreamId', 'turnKey', 'thinkingTokens', 'clientVersion', 'settingsHash', 'reasoningEffort', 'parentSessionId', 'sessionKind', 'sessionId'] as const) Object.assign(e, { [key]: accounted[key] ?? null });
        if (accounted.hasThinking !== undefined) Object.assign(e, { hasThinking: accounted.hasThinking });
        if (accounted.outcome !== undefined) Object.assign(e, { outcome: accounted.outcome });
        if (merge.removeCounts) {
          this.revision += 1;
          const counts = merge.removeCounts;
          const key = merge.removeKey!;
          const total = totals.get(key);
          if (total) {
            for (const k of Object.keys(counts) as (keyof typeof counts)[]) total[k] -= counts[k];
            this.saveAppendTotal(key, total, batch);
          }
        }
        if (merge.skip) return merge.id ?? 0;
        const row = addToTotals(totals, e);
        if (batch) preserveImportedCost(row, accounted);
        const watermark = this.saveAppendTotal(storedTotalKey(row), row, batch);
        const id = Number(this.statements.insertRequest.run(day, e.failed ? 1 : 0, JSON.stringify(e)).lastInsertRowid);
        if (merge.relinkKey) {
          // Reconciliation already recorded the proxy identity with a placeholder row id.
          this.statements.linkIdentity.run(id, identityKey(e));
          this.statements.linkIdentity.run(id, merge.relinkKey);
        } else rememberUsage(this.db, accounted, id, row.start, day);
        if (!batch && matchLegacyUsage(this.db, [identityKey(e)])) {
          this.totals = null; this.revision += 1;
          this.bumpBucketWatermark();
          return (this.statements.identityRow.get(identityKey(e)) as { row_id: number }).row_id;
        }
        this.appendedBuckets = [toBucket(row)];
        this.appendedWatermark = watermark;
        return id;
      };
      id = batch ? write() : this.db.transaction(write).immediate();
    } catch (err) {
      // The mirror already counted it; reload from the rolled-back table.
      this.totals = null;
      this.appendedBuckets = [];
      this.appendedWatermark = 0;
      throw err;
    }
    if (this.prunedOn !== localDay(Date.now())) this.prune();
    if (e.sessionId) this.conversationAccounts.set(conversationKey(e), e.authIndex);
    return { ...e, id };
  }

  private saveAppendTotal(key: string, total: ActivityTotal, batch?: ImportBatch): number {
    if (batch) {
      // Preserve last-touch write order so fresh readers see the same tie order as repeated upserts.
      batch.dirty.delete(key);
      batch.dirty.set(key, total);
      batch.mutations++;
      return 0;
    }
    this.statements.saveTotal.run(key, JSON.stringify(total));
    return this.bumpBucketWatermark();
  }

  /** The conversation's previous account on this model, when this attempt went to another one. */
  private movedFrom(e: ActivityEvent): string | null {
    if (!e.sessionId || !e.authIndex) return null;
    const key = conversationKey(e);
    if (!this.conversationAccounts.has(key)) {
      const row = this.statements.conversation.get(e.sessionId, e.model) as RequestRow | undefined;
      this.conversationAccounts.set(key, row ? toStored(row).authIndex : null);
    }
    const previous = this.conversationAccounts.get(key) ?? null;
    return previous && previous !== e.authIndex ? previous : null;
  }

  page(query: ActivityPageQuery): ActivityPage {
    const q = normalizeQuery(query);
    if (!q) return { events: [], more: false };
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (q.day !== null) {
      where.push('day = ?');
      params.push(q.day);
    }
    if (q.failedOnly) where.push('failed = 1');
    const scope = scopeClause(q.scope);
    if (scope) {
      where.push(scope.sql);
      params.push(...scope.params);
    }
    if (q.before !== null) {
      where.push('id < ?');
      params.push(q.before);
    }
    const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
    // One extra row says whether another page follows.
    const rows = this.db.prepare(`SELECT id, event FROM requests ${filter} ORDER BY id DESC LIMIT ?`).all(...params, ACTIVITY_PAGE_SIZE + 1) as RequestRow[];
    return { events: rows.slice(0, ACTIVITY_PAGE_SIZE).map(toStored), more: rows.length > ACTIVITY_PAGE_SIZE };
  }

  /** Each day with stored requests in `scope`, newest first; cost comes from the day's totals. */
  daySummaries(rawScope: ActivityScope = EVERY_REQUEST): ActivityDaySummary[] {
    const scope = normalizeScope(rawScope);
    const clause = scopeClause(scope);
    const sql = `SELECT day, count(*) AS requests, sum(failed) AS failed, max(id) AS newestId FROM requests ${clause ? `WHERE ${clause.sql}` : ''} GROUP BY day ORDER BY day DESC`;
    // One WAL read snapshot keeps request counts, newestId and totals consistent with concurrent writes.
    return this.db.transaction(() => {
      const rows = this.db.prepare(sql).all(...(clause?.params ?? [])) as Pick<ActivityDaySummary, 'day' | 'requests' | 'failed' | 'newestId'>[];
      const cost = new Map<string, Pick<ActivityDaySummary, 'costUsd' | 'unpricedRequests'>>();
      for (const t of this.totalsList()) {
        if (!inScope(scope, t)) continue;
        const c = cost.get(t.day) ?? { costUsd: 0, unpricedRequests: 0 };
        c.costUsd += t.costUsd;
        c.unpricedRequests += t.unpricedRequests;
        cost.set(t.day, c);
      }
      return rows.map((r) => ({ ...r, ...(cost.get(r.day) ?? { costUsd: 0, unpricedRequests: 0 }) }));
    })();
  }

  /** Days with stored requests, newest first. */
  days(): string[] {
    return (this.db.prepare('SELECT DISTINCT day FROM requests ORDER BY day DESC').all() as { day: string }[]).map((r) => r.day);
  }

  /** All of one day's requests in `scope`, newest first. */
  day(day: string, failedOnly = false, scope: ActivityScope = EVERY_REQUEST): StoredActivityEvent[] {
    if (typeof day !== 'string' || !DAY_KEY.test(day)) return [];
    const clause = scopeClause(normalizeScope(scope));
    const sql = `SELECT id, event FROM requests WHERE day = ?${failedOnly === true ? ' AND failed = 1' : ''}${clause ? ` AND ${clause.sql}` : ''} ORDER BY id DESC`;
    return (this.db.prepare(sql).all(day, ...(clause?.params ?? [])) as RequestRow[]).map(toStored);
  }

  /**
   * Coverage starts at the first proxy record carrying a session or response ID; earlier client-log rows are excluded.
   */
  coverage(): ProxyCoverage {
    const first = (this.db.prepare("SELECT value FROM meta WHERE key = 'first-matchable-proxy'").get() as { value: string } | undefined)?.value ?? null;
    if (first === null) return { since: null, clients: [] };
    const since = Date.parse(first);
    const rows = this.db.prepare(`SELECT provider, client,
      count(*) AS requests, sum(matched) AS viaProxy FROM usage_identities INDEXED BY usage_coverage_groups
      WHERE source = 'client-log' AND at >= ? GROUP BY provider, client ORDER BY requests DESC`)
      .all(first) as ProxyCoverage['clients'];
    return { since, clients: rows };
  }

  /** Thinking costs and alternatives from retained turns; null for a malformed query. */
  thinking(q: ThinkingQuery, models: OfferedModel[]) { return thinkingActivity(this.db, q, models, this.retainedTurns); }
  /** Combination cards and Compare table for the Overview; null for a malformed query. */
  compare(q: CompareQuery, quota?: QuotaContext) { return this.db.transaction(() => compareActivity(this.db, this.loadTotals().values(), q, Date.now(), quota, this.retainedTurns))(); }
  /** Usage of a session set and its descendants (#293); null for a malformed query. */
  sessionUsage(q: unknown, quota?: QuotaContext) { return this.db.transaction(() => sessionSetReport(this.db, q, Date.now(), quota))(); }
  /** Prompt bloat, cost anatomy, cold cache misses and top burn sessions for Activity → Waste. */
  waste(q: WasteQuery) { return this.db.transaction(() => wasteActivity(this.db, q, Date.now()))(); }

  totalsList(): ActivityDayTotal[] {
    return dailyTotals(this.loadTotals().values());
  }

  /** First local day held by each Activity store. */
  activityOlderBoundaries(): { totals: string | null; requests: string } {
    let totals: string | null = null;
    for (const total of this.loadTotals().values()) {
      if (totals === null || total.day < totals) totals = total.day;
    }
    // A day past retention stays stored until the next prune, so the oldest stored day bounds remote reads too.
    const kept = oldestKeptDay(Date.now(), this.config.retentionDays);
    const stored = (this.db.prepare('SELECT min(day) AS day FROM requests').get() as { day: string | null }).day;
    return { totals, requests: stored !== null && stored < kept ? stored : kept };
  }

  /** Totals for the latest `days` local days; null returns all. */
  buckets(days: number | null): ActivityBucket[] {
    const all = [...this.loadTotals().values()];
    if (days === null) return all.map(toBucket);
    const wanted = new Set(lastDays(Date.now(), days));
    return all.filter((t) => wanted.has(t.day)).map(toBucket);
  }

  /** Both ranges use one clock and share bucket objects from the same totals. */
  bucketSnapshot(days: number | null, includeHeld = true): ActivityBucketSnapshot {
    return this.db.transaction(() => {
      const watermark = this.bucketWatermark();
      const now = Date.now();
      const heldDays = !includeHeld || days === null ? null : new Set(lastDays(now, days));
      const forecastDays = new Set(lastDays(now, RHYTHM_LOOKBACK_DAYS));
      const held: ActivityBucket[] = [];
      const forecast: ActivityBucket[] = [];
      for (const total of this.loadTotals().values()) {
        const inHeld = includeHeld && (heldDays === null || heldDays.has(total.day));
        const inForecast = forecastDays.has(total.day);
        if (!inHeld && !inForecast) continue;
        const bucket = toBucket(total);
        if (inHeld) held.push(bucket);
        if (inForecast) forecast.push(bucket);
      }
      return { held, forecast, watermark };
    })();
  }

  private bucketWatermark(): number {
    return (this.statements.readWatermark.get() as { v: number } | undefined)?.v ?? 0;
  }

  /** Monotonic totals mutation sequence; decoupled from `requests.id` so pruning never reuses watermarks. */
  private bumpBucketWatermark(mutations = 1): number {
    const next = this.bucketWatermark() + mutations;
    this.statements.saveWatermark.run(String(next));
    return next;
  }

  /** Deletes requests outside the retention setting; their totals stay. */
  prune(): void {
    this.prunedOn = localDay(Date.now());
    const oldest = oldestKeptDay(Date.now(), this.config.retentionDays);
    this.statements.prune.run(oldest);
    this.db.pragma('incremental_vacuum');
  }

  clear(): void {
    this.exporter?.cancelCurrent();
    this.retainedTurns.clear();
    durableTransaction(this.db, () => {
      this.db.exec("DELETE FROM thinking_test_runs; DELETE FROM request_settings; DELETE FROM canary_results; DELETE FROM requests; DELETE FROM activity_totals; DELETE FROM usage_identities; DELETE FROM meta WHERE key = 'first-matchable-proxy';");
      this.db.exec(ARCHIVE_CLEAR_SQL);
      this.db.exec('DELETE FROM eval_cases; DELETE FROM archive_pins; DELETE FROM archive_pieces WHERE thread_id IS NULL OR thread_id NOT IN (SELECT id FROM archive_threads)');
      this.bumpBucketWatermark();
    });
    this.totals = new Map();
    this.conversationAccounts.clear();
    this.knownParents.clear();
  }

  /** Drops the caches too: the next open may find another file (set aside, or imported). */
  close(): void {
    this.exporter?.cancelCurrent(); this.exporter = null;
    this.exportStartupWarning = null;
    this.retainedTurns.clear();
    this.conn?.close();
    this.conn = null;
    this.archiveStore = null;
    this.totals = null;
    this.conversationAccounts.clear();
    this.knownParents.clear();
    this.checkpoints.clear();
  }

  private loadTotals(): Map<string, ActivityTotal> {
    const version = this.db.pragma('data_version', { simple: true }) as number;
    if (this.totalsVersion !== version) this.totals = null;
    this.totalsVersion = version;
    if (this.totals) return this.totals;
    this.totals = readTotals(this.db);
    return this.totals;
  }
}
