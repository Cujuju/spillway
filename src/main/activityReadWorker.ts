import { parentPort, workerData } from 'node:worker_threads';
import { ActivityHistory } from './activityHistory';
import type { HistorySource } from './clickhouseHistory';
import { ActivityLog } from './activityStore';
import { repeatedRead } from './repeatedRead';
import { TraceStore } from './traceStore';
import { installCatalogPrices, type CatalogPrices } from '@shared/modelPrices';
import type { Request, WorkerConfig, WorkerMessage } from './activityProtocol';
import { createQuotaReceiver } from './quotaSamples';

const port = parentPort!;
installCatalogPrices((workerData as WorkerConfig).catalogPrices);
const config = workerData as WorkerConfig & { history?: HistorySource };
const history = config.history ? new ActivityHistory(config, config.history) : undefined;
const log = history?.log ?? new ActivityLog({ ...config, readonly: true });
const localRead = <A extends unknown[], R>(read: (...args: A) => R, eligible?: (...args: A) => boolean) =>
  history ? read : repeatedRead(() => log.db, read, eligible);

const methods = {
  historyFetch: history && (() => {
    void history.fetch().then(() => ({}), (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))
      .then((value) => port.postMessage({ event: 'history-fetched', value } satisfies WorkerMessage));
  }),
  historyMerge: history?.merge.bind(history),
  names: history?.names.bind(history),
  evalList: history?.evalList.bind(history),
  compare: history?.compare.bind(history),
  thinking: (...args: Parameters<ActivityLog['thinking']>) => log.db.transaction(() => log.thinking(...args))(),
  setPrices: (prices: CatalogPrices) => (history ?? log).setPrices(prices),
  page: (q: Parameters<ActivityLog['page']>[0]) => history ? history.page(q) : log.page(q),
  day: (...args: Parameters<ActivityLog['day']>) => (history ?? log).day(...args),
  days: () => log.days(),
  daySummaries: localRead(log.daySummaries.bind(log)),
  totalsList: localRead(log.totalsList.bind(log)),
  planSpend: localRead(log.planSpend.bind(log)),
  clickhouseStatus: () => log.db.transaction(() => log.clickhouseStatus())(),
  planMeasurements: log.planMeasurements.bind(log),
  buckets: (days: Parameters<ActivityLog['buckets']>[0]) => log.buckets(days),
  bucketSnapshot: (...args: Parameters<ActivityLog['bucketSnapshot']>) => log.bucketSnapshot(...args),
  waste: localRead(log.waste.bind(log), q => q?.to <= Date.now()),
  canaryResults: (q: Parameters<ActivityLog['canaryResults']>[0]) => log.canaryResults(q),
  driftQuery: localRead(log.driftQuery.bind(log)),
  health: (scope: Parameters<ActivityLog['health']>[0]) => log.health(scope),
  coverage: () => history ? history.coverage() : log.coverage(),
  thinkingTests: () => log.thinkingTests(),
  traceQuery: history ? log.traceQuery.bind(log) : TraceStore.localQuery(() => log.db),
  traceAttempts: (q: Parameters<ActivityLog['traceAttempts']>[0]) => log.traceAttempts(q),
  archiveStorage: () => log.archiveStorage(),
  databaseSpace: () => log.databaseSpace(),
  close: () => (history ?? log).close(),
} satisfies Record<import('./historyService').ReadMethod, unknown> & Record<string, unknown>;

const receiveQuota = createQuotaReceiver();
let queue = Promise.resolve();
port.on('message', (request: Request) => {
  queue = queue.then(async () => {
    try {
      const fn = methods[request.method as keyof typeof methods] as ((...args: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`Unsupported read worker method: ${request.method}`);
      receiveQuota(request);
      const value = await fn(...request.args);
      port.postMessage({ id: request.id, value });
      if (request.method === 'close') port.close();
    } catch (e) {
      port.postMessage({ id: request.id, error: e instanceof Error ? e.message : String(e) });
    }
  });
});
