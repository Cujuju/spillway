import type { ActivityLog, ActivityConfig } from './activityStore';
import type { CompactionOutcome } from './activityCompaction';
import type { conversationNames } from './conversationNames';
import type { ActivityImportState, ArchiveMigrationState } from '@shared/ipc';
import type { CatalogPrices } from '@shared/modelPrices';
import type { ActivityBucketDelta, StoredActivityEvent } from '@shared/types';
import type { AccountedActivityEvent } from './usageLedger';
/** Stored results for the batch's leading appends, in order; `error` is the first append that failed, which ends the batch. */
export type AppendBatchResult = { stored: (StoredActivityEvent | null)[]; error?: string };
export type ActivityMethods = Pick<ActivityLog, 'contextSave' | 'contextList' | 'contextLoad' | 'contextDelete' | 'thinkingTestPrepare' | 'thinkingTestSave' | 'thinkingTests' | 'priceSnapshot' | 'pricesChanged' | 'setPrices' | 'canaryLastRunAt' | 'canaryAnchor' | 'setCanaryAnchor' | 'driftQuery' | 'health' | 'canarySave' | 'canaryResults' | 'append' | 'page' | 'day' | 'days' | 'daySummaries' | 'totalsList' | 'thinking' | 'compare' | 'planMeasurements' | 'planWindows' | 'sessionUsage' | 'waste' | 'buckets' | 'bucketSnapshot' | 'coverage' | 'clear' | 'setAccountMap' | 'archiveObserve' | 'archiveIngestBatch' | 'archiveDetail' | 'archiveStatus' | 'archiveSyncState' | 'archiveStorage' | 'databaseSpace' | 'archiveExportWarning' | 'archivePolicy' | 'archiveClear' | 'archiveClearAcknowledged' | 'archiveExportPrepare' | 'archiveExportStatus' | 'archiveExportStart' | 'archiveExportCancel' | 'clickhouseStatus' | 'clickhouseConfigure' | 'clickhousePrepare' | 'clickhouseAcknowledge' | 'clickhouseFail' | 'clickhouseRetry' | 'clickhouseClear' | 'clickhouseMirrorUsage' | 'diagnosticSnapshot' | 'traceQuery' | 'traceAttempts'> & {
  /** No abort signal: it cannot cross the worker boundary. */
  names(sessionIds: unknown): ReturnType<typeof conversationNames.names>;
  /** Replies once expired requests are hidden; bounded steps delete them after the reply. */
  prune(): void;
  setRetention(days: number): void;
  activityOlderBoundaries: ActivityLog['activityOlderBoundaries'];
  /** Wire form of queued `append` calls; ActivityRpc sends runs of them as one request. */
  appendBatch(events: AccountedActivityEvent[]): AppendBatchResult;
  close(): Promise<void>;
};
export type EvalMethods = Pick<ActivityLog, 'evalList' | 'saveReplay' | 'evalGet' | 'evalCreate' | 'evalRevise' | 'evalDelete' | 'evalExport' | 'evalImport'>;
export type Method = keyof (ActivityMethods & EvalMethods);
/** Pure SELECT-only SQLite methods safe to run concurrently in the WAL reader worker. */
export const READ_ONLY_ACTIVITY_METHODS: ReadonlySet<Method> = new Set<Method>([
  'page', 'day', 'days', 'daySummaries', 'totalsList', 'buckets', 'bucketSnapshot',
  'waste', 'driftQuery', 'health', 'coverage', 'thinkingTests',
  // Runs on the WAL reader; may briefly lag writes still queued on the writer worker.
  'traceQuery', 'traceAttempts', 'archiveStorage', 'databaseSpace',
]);
/**
 * Writer calls that jump queued calls (startup replay, #491). Each needs no queued call first;
 * reports accept the WAL reader's lag. Excluded: sessionUsage (docs/agent-api.md freshness), capture ingest.
 */
export const PRIORITY_ACTIVITY_METHODS: ReadonlySet<Method | keyof HistoryMethods> = new Set<Method>([
  'clickhouseStatus', 'clickhouseRetry', 'clickhouseClear', 'clickhouseConfigure', 'activityOlderBoundaries', 'archiveStatus', 'archiveSyncState', 'thinking', 'compare', 'planMeasurements', 'planWindows',
]);
export interface HistoryMethods {
  /** Returns at once; `history-fetched` follows, so ClickHouse never holds the read queue. */
  historyFetch: () => void;
  historyTestPrepare: (id: number, req: Parameters<ActivityLog['thinkingTestPrepare']>[0]) => void;
  historyMerge: import('./activityHistory').ActivityHistory['merge'];
}
type WorkerMethods = ActivityMethods & EvalMethods & HistoryMethods;
export type Request = { [K in keyof WorkerMethods]: { id: number; method: K; args: Parameters<WorkerMethods[K]> } }[keyof WorkerMethods];
export type Reply = { id: number; value?: unknown; error?: string };
export type TestPlanReply = { id: number } & ({ prepared: Awaited<ReturnType<ActivityLog['thinkingTestPrepare']>> } | { error: string });
export type WorkerMessage = Reply
  | { event: 'progress'; value: ActivityImportState }
  | { event: 'migration'; value: ArchiveMigrationState }
  | { event: 'compaction'; value: CompactionOutcome | { state: 'compacting'; done: number; total: number } }
  | { event: 'reset' }
  | { event: 'test-prepared'; value: TestPlanReply }
  | { event: 'history-fetched'; value: { error?: string } }
  | { event: 'buckets'; value: ActivityBucketDelta };
/** Each worker installs the main process's price catalog before it prices anything. */
export type WorkerConfig = ActivityConfig & { catalogPrices: CatalogPrices };
