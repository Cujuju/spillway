import { parentPort, workerData } from 'node:worker_threads';
import { prepareTest } from './thinkingTestPlan';
import { localTestArchive } from './archiveStore';
import { ActivityHistory } from './activityHistory';
import type { HistorySource } from './clickhouseHistory';
import { ActivityLog } from './activityStore';
import { TraceStore } from './traceStore';
import { installCatalogPrices, type CatalogPrices } from '@shared/modelPrices';
import type { Request, WorkerConfig, WorkerMessage } from './activityProtocol';

const port = parentPort!;
installCatalogPrices((workerData as WorkerConfig).catalogPrices);
const config = workerData as WorkerConfig & { history?: HistorySource };
const history = config.history ? new ActivityHistory(config, config.history) : undefined;
const log = history?.log ?? new ActivityLog({ ...config, readonly: true });

let planning: AbortController | undefined;
const methods = {
  thinkingTestPrepare: (req: Parameters<ActivityLog['thinkingTestPrepare']>[0]) =>
    prepareTest(log.db, localTestArchive(log.db), req, log.retainedTurns),
  historyTestPrepare: history && ((id: number, req: Parameters<ActivityLog['thinkingTestPrepare']>[0]) => {
    planning?.abort();
    const controller = planning = new AbortController();
    void history.thinkingTestPrepare(req, controller.signal).then(
      prepared => controller.signal.aborted ? { id, error: 'Thinking test planning canceled' } : { id, prepared },
      () => ({ id, error: 'Could not prepare the thinking test' }),
    ).then(value => port.postMessage({ event: 'test-prepared', value } satisfies WorkerMessage));
  }),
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
  daySummaries: (scope: Parameters<ActivityLog['daySummaries']>[0]) => log.daySummaries(scope),
  totalsList: () => log.totalsList(),
  buckets: (days: Parameters<ActivityLog['buckets']>[0]) => log.buckets(days),
  bucketSnapshot: (...args: Parameters<ActivityLog['bucketSnapshot']>) => log.bucketSnapshot(...args),
  waste: (q: Parameters<ActivityLog['waste']>[0]) => log.waste(q),
  canaryResults: (q: Parameters<ActivityLog['canaryResults']>[0]) => log.canaryResults(q),
  driftQuery: (q: Parameters<ActivityLog['driftQuery']>[0]) => log.driftQuery(q),
  health: (scope: Parameters<ActivityLog['health']>[0]) => log.health(scope),
  coverage: () => history ? history.coverage() : log.coverage(),
  thinkingTests: () => log.thinkingTests(),
  traceQuery: history ? log.traceQuery.bind(log) : TraceStore.localReader(() => log.db),
  traceAttempts: (q: Parameters<ActivityLog['traceAttempts']>[0]) => log.traceAttempts(q),
  archiveStorage: () => log.archiveStorage(),
  databaseSpace: () => log.databaseSpace(),
  close: () => (history ?? log).close(),
} satisfies Record<import('./historyService').ReadMethod, unknown> & Record<string, unknown>;

let queue = Promise.resolve();
port.on('message', (request: Request) => {
  queue = queue.then(async () => {
    try {
      const fn = methods[request.method as keyof typeof methods] as ((...args: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`Unsupported read worker method: ${request.method}`);
      const value = await fn(...request.args);
      port.postMessage({ id: request.id, value });
      if (request.method === 'close') port.close();
    } catch (e) {
      port.postMessage({ id: request.id, error: e instanceof Error ? e.message : String(e) });
    }
  });
});
