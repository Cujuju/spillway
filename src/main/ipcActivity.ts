import { activityLog, activityImportState, priceCatalog } from './activityService';
import { clickhouseActivityReader, withClickHousePaused } from './clickhouseService';
import { withEvalDeletion } from './evalService';
import { planAccounts } from './planAccounts';
import { history } from './historyStore';
import { management } from './managementClient';
import { clearThinkingTests } from './thinkingTestService';
import { usage } from './usagePoller';
import type { QuotaContext } from './quotaValue';
import type { Handlers } from './ipcHandlers';

/** Longest preset (1 year); a longer renderer-supplied day count returns everything rather than building a huge day set. */
const MAX_BUCKET_DAYS = 365;

/** Live accounts and quota history for implied plan values (quotaValue.ts). */
export const quotaContext = (): QuotaContext => ({
  samples: history.all(),
  credentials: (usage.latest()?.credentials ?? []).map((c) => ({
    id: c.id, authIndex: c.authIndex, provider: c.provider, planLabel: c.plan?.label ?? null,
    windows: c.windows.map((w) => ({ key: w.key, durationMs: w.durationMs, scoped: w.scoped })),
  })),
});

export const activityHandlers = {
  priceCatalog: () => ({ prices: priceCatalog.prices(), info: priceCatalog.info() }),
  driftQuery: (q) => activityLog.call('driftQuery', q),
  canaryResults: (q) => activityLog.call('canaryResults', q),
  activityImportState: () => activityImportState(),
  activityPage: (query) => activityLog.call('page', query),
  activityOlderBuckets: (span) => clickhouseActivityReader.buckets(span),
  activityOlderDays: (query) => clickhouseActivityReader.days(query),
  activityOlderPage: (query) => clickhouseActivityReader.page(query),
  activityDay: (day, failedOnly, scope) => activityLog.call('day', day, failedOnly, scope),
  activityDaySummaries: (scope) => activityLog.call('daySummaries', scope),
  activityTotals: () => activityLog.call('totalsList'),
  activityThinking: async (q) => {
    const credentials = usage.latest()?.credentials ?? [];
    const lists = await Promise.all(credentials.map(async (c) => {
      try { return (await management.credentialModels(c.name)).map((m) => ({ ...m, provider: c.provider })); }
      catch (error) { console.error('Thinking credential models failed', c.name, error); return []; }
    }));
    return activityLog.call('thinking', q, lists.flat());
  },
  activityCompare: (q) => activityLog.call('compare', q, quotaContext()),
  activityPlanMeasurements: async (mode = 'full') => {
    const safeMode = mode === 'fast' || mode === 'refresh' ? mode : 'full';
    const remote = await clickhouseActivityReader.plans(Date.now(), safeMode);
    const context = quotaContext();
    const accounts = planAccounts(usage.latest()?.credentials ?? []);
    if (remote.state === 'pending') {
      const local = await activityLog.call('planMeasurements', context, accounts, { state: 'off' });
      return { ...local, remotePending: true };
    }
    const result = await activityLog.call('planMeasurements', context, accounts, remote);
    return { ...result, remotePending: false };
  },
  activityPlanWindows: () => activityLog.call('planWindows', quotaContext()),
  activityWaste: (q) => activityLog.call('waste', q),
  activityHealth: (scope) => activityLog.call('health', scope),
  activityCoverage: () => activityLog.call('coverage'),
  traceQuery: (q) => activityLog.call('traceQuery', q ?? {}),
  traceAttempts: (q) => activityLog.call('traceAttempts', q),
  activityBucketSnapshot: (days, includeHeld = true) => {
    const n = Math.max(1, Math.floor(Number(days) || 1));
    return activityLog.call('bucketSnapshot', days === null || n > MAX_BUCKET_DAYS ? null : n, includeHeld !== false);
  },
  clearActivity: () => withEvalDeletion(() => clearThinkingTests(() => withClickHousePaused(() => activityLog.call('clear')))),
  conversationNames: (sessionIds) => activityLog.call('names', sessionIds),
  moveConversation: (sessionId, authIndex) => management.moveConversation(String(sessionId), String(authIndex)),
} satisfies Partial<Handlers>;
