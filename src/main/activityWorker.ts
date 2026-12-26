import { setImmediate as yieldTurn } from 'node:timers/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { compactIfRequested } from './activityCompaction';
import { bucketKey } from '@shared/activityCounts';
import type { ActivityBucket, StoredActivityEvent } from '@shared/types';
import type { AccountedActivityEvent } from './usageLedger';
import { ActivityLog } from './activityStore';
import { installCatalogPrices } from '@shared/modelPrices';
import { startClientLogSync } from './clientLogSync';
import { startTitleExport } from './titleExport';
import type { ActivityMethods, AppendBatchResult, EvalMethods, Request, WorkerConfig } from './activityProtocol';
const port = parentPort!;
const errorText = (e: unknown): string => e instanceof Error ? e.message : String(e);
const config = workerData as WorkerConfig;
installCatalogPrices(config.catalogPrices);
const outcome = compactIfRequested(config.activityDb, config.databaseKey, {
  started: (total) => port.postMessage({ event: 'compaction', value: { state: 'compacting', done: 0, total } }),
});
if (outcome) {
  port.postMessage({ event: 'compaction', value: outcome });
  if (outcome.state === 'failed') console.error('[activity] compaction failed:', outcome.error);
}
const log = new ActivityLog(config, (value) => port.postMessage({ event: 'migration', value }));
// Cap live chart renders at four per second while acknowledging each write immediately.
const BUCKET_PUBLISH_MS = 250;
const pendingBuckets = new Map<string, ActivityBucket>();
let bucketTimer: ReturnType<typeof setTimeout> | undefined;
let pendingWatermark = 0;
let resetTimer: ReturnType<typeof setTimeout> | undefined;

function discardBuckets(): void {
  clearTimeout(bucketTimer);
  bucketTimer = undefined;
  pendingBuckets.clear();
}

function queueBuckets(buckets: readonly ActivityBucket[], watermark: number): void {
  // The coming reset makes readers load the stored totals, these included.
  if (resetTimer) return;
  // Each row replaces the full bucket. A snapshot can skip the batch only if it covers the last write.
  for (const bucket of buckets) pendingBuckets.set(bucketKey(bucket), bucket);
  pendingWatermark = watermark;
  bucketTimer ??= setTimeout(() => {
    port.postMessage({ event: 'buckets', value: { watermark: pendingWatermark, buckets: [...pendingBuckets.values()] } });
    discardBuckets();
  }, BUCKET_PUBLISH_MS);
}

const reset = () => {
  clearTimeout(resetTimer);
  resetTimer = undefined;
  discardBuckets();
  port.postMessage({ event: 'reset' });
};
/** Each proxy record that replaces its client-log copy needs a reset, and a replay brings hundreds; every reset reloads the page. */
function queueReset(): void {
  discardBuckets();
  resetTimer ??= setTimeout(reset, BUCKET_PUBLISH_MS);
}
void log.prune();
try { log.archiveExportReset(); }
catch (error) { log.archiveExportStartupError(`Portable export startup cleanup failed: ${String(error)}`); }
reset();
const startSync = () => startClientLogSync(log, reset,
  (value) => port.postMessage({ event: 'progress', value }));
let stop = startSync();
const titles = startTitleExport(log);
const ARCHIVE_PRUNE_INTERVAL_MS = 60 * 60_000;
let closing = false;
let cdcPruning = false;
function runArchiveMaintenance(force = false): void {
  try {
    void log.archivePruneBackground(force).catch((error) => console.error('[archive] maintenance failed:', error));
  } catch (error) {
    console.error('[archive] maintenance failed:', error);
  }
}
async function pruneCdcChunks(): Promise<void> {
  if (cdcPruning) return;
  cdcPruning = true;
  try {
    // Checked after each yield: close() may have run while queued calls were served.
    for (const _ of log.clickhouseCdcPrune()) {
      await yieldTurn();
      if (closing) break;
    }
  } catch (error) {
    console.error('[clickhouse] CDC maintenance failed:', error);
  } finally {
    cdcPruning = false;
  }
}
// Deferred past reset() so the WAL reader spawns and serves UI calls immediately on large databases.
const startupMaintenance = setImmediate(() => {
  if (closing) return;
  runArchiveMaintenance(true);
  try {
    void log.vacuumFreelist().catch((error) => console.error('[activity] startup vacuum failed:', error));
  } catch (error) {
    console.error('[activity] startup vacuum failed:', error);
  }
});
startupMaintenance.unref();
const archiveMaintenance = setInterval(() => {
  runArchiveMaintenance();
  void pruneCdcChunks();
}, ARCHIVE_PRUNE_INTERVAL_MS).unref();
/** Stores one event. What it changed is announced through `committed`, which the caller runs once other connections can read it. */
function appendOne(e: AccountedActivityEvent, committed: (() => void)[]): StoredActivityEvent | null {
  const revision = log.revision;
  const stored = log.append(e);
  try { log.archiveObserve(e); }
  finally {
    const { lastAppendBuckets: buckets, lastAppendWatermark: watermark } = log;
    if (revision !== log.revision) committed.push(queueReset);
    else if (stored && buckets.length) committed.push(() => queueBuckets(buckets, watermark));
  }
  return stored;
}
const methods: Omit<ActivityMethods, 'clear' | 'names'> & EvalMethods & { clear(): Promise<void> } = {
  contextSave: (...args) => log.contextSave(...args), contextList: () => log.contextList(),
  contextLoad: (...args) => log.contextLoad(...args), contextDelete: id => log.contextDelete(id),
  thinkingTestPrepare: (req) => log.thinkingTestPrepare(req), thinkingTestSave: (test) => log.thinkingTestSave(test), thinkingTests: () => log.thinkingTests(),
  priceSnapshot: () => log.priceSnapshot(),
  pricesChanged: () => { log.pricesChanged(); reset(); },
  setPrices: (prices) => log.setPrices(prices),
  canaryLastRunAt: () => log.canaryLastRunAt(), canaryAnchor: () => log.canaryAnchor(), setCanaryAnchor: (at) => log.setCanaryAnchor(at),
  driftQuery: (q) => log.driftQuery(q), canarySave: (r) => log.canarySave(r), canaryResults: (q) => log.canaryResults(q),
  health: (scope) => log.health(scope),
  saveReplay: (outcome) => log.saveReplay(outcome),
  evalList: () => log.evalList(), evalGet: (id, revision) => log.evalGet(id, revision),
  evalCreate: (...args) => log.evalCreate(...args), evalRevise: (...args) => log.evalRevise(...args),
  evalDelete: (id) => log.evalDelete(id), evalExport: (...args) => log.evalExport(...args), evalImport: (file) => log.evalImport(file),
  append: (e) => {
    const committed: (() => void)[] = [];
    try { return appendOne(e, committed); }
    finally { for (const announce of committed) announce(); }
  },
  appendBatch: (events) => {
    const committed: (() => void)[] = [];
    try {
      const result = log.appendTogether((): AppendBatchResult => {
        const stored: AppendBatchResult['stored'] = [];
        for (const e of events) {
          try { stored.push(appendOne(e, committed)); }
          catch (error) { return { stored, error: errorText(error) }; }
        }
        return { stored };
      });
      for (const announce of committed) announce();
      return result;
    } catch (error) { return { stored: [], error: errorText(error) }; }
  },
  page: (q) => log.page(q), day: (...args) => log.day(...args), days: () => log.days(),
  daySummaries: (scope) => log.daySummaries(scope), totalsList: () => log.totalsList(), thinking: (q, models) => log.thinking(q, models), compare: (q, quota) => log.compare(q, quota),
  planMeasurements: (...args) => log.planMeasurements(...args),
  planWindows: (quota) => log.planWindows(quota), sessionUsage: (q, quota) => log.sessionUsage(q, quota), waste: (q) => log.waste(q),
  buckets: (days) => log.buckets(days), bucketSnapshot: (...args) => log.bucketSnapshot(...args), coverage: () => log.coverage(),
  activityOlderBoundaries: () => log.activityOlderBoundaries(),
  databaseSpace: () => log.databaseSpace(),
  clear: async () => { await stop(); log.clear(); reset(); stop = startSync(); },
  // Never awaited: the queue would hold every queued call until the bounded prune steps finish (#552).
  prune: () => { const revision = log.revision; void log.prune(); if (revision !== log.revision) reset(); },
  setRetention: (days) => { const revision = log.revision; void log.setRetention(days); if (revision !== log.revision) reset(); },
  setAccountMap: async (accounts, links) => {
    const changed = await log.setAccountMap(accounts, links);
    if (changed) reset();
    return changed;
  },
  archiveObserve: (e) => log.archiveObserve(e), archiveIngestBatch: (ps) => log.archiveIngestBatch(ps),
  archiveDetail: (id) => log.archiveDetail(id),
  archiveStatus: () => log.archiveStatus(), archiveSyncState: () => log.archiveSyncState(), archiveStorage: () => log.archiveStorage(), archiveExportWarning: () => log.archiveExportWarning(), archivePolicy: (p) => log.archivePolicy(p), archiveClear: () => log.archiveClear(), archiveClearAcknowledged: () => log.archiveClearAcknowledged(),
  archiveExportPrepare: (o) => log.archiveExportPrepare(o), archiveExportStatus: (id) => log.archiveExportStatus(id),
  archiveExportStart: (id, file) => log.archiveExportStart(id, file), archiveExportCancel: (id) => log.archiveExportCancel(id),
  clickhouseStatus: () => log.clickhouseStatus(), clickhouseConfigure: (c) => { log.clickhouseConfigure(c); titles.refresh(); },
  clickhousePrepare: () => log.clickhousePrepare(), clickhouseAcknowledge: (t, d) => log.clickhouseAcknowledge(t, d),
  clickhouseFail: (t, n, e) => log.clickhouseFail(t, n, e), clickhouseRetry: () => log.clickhouseRetry(), clickhouseClear: () => log.clickhouseClear(), clickhouseMirrorUsage: (r, o) => log.clickhouseMirrorUsage(r, o),
  diagnosticSnapshot: (id, bodies) => log.diagnosticSnapshot(id, bodies),
  traceQuery: (q) => log.traceQuery(q), traceAttempts: (q) => log.traceAttempts(q),
  close: async () => {
    closing = true;
    clearTimeout(resetTimer);
    discardBuckets();
    clearImmediate(startupMaintenance);
    clearInterval(archiveMaintenance);
    await titles.stop();
    await stop();
    await log.archiveExportDispose();
    log.close();
  },
};
let queue = Promise.resolve();
port.on('message', (request: Request) => {
  queue = queue.then(async () => {
    try {
      const fn = methods[request.method as keyof typeof methods] as ((...args: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`Unsupported worker method: ${request.method}`);
      const value = await fn(...request.args);
      port.postMessage({ id: request.id, value });
      if (request.method === 'close') port.close();
    } catch (e) { port.postMessage({ id: request.id, error: errorText(e) }); }
  });
});
