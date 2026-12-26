import { activityRead, syncHistory, stopHistory, historyNames } from './historyService';
import { activityLog, activityImportState, priceCatalog } from './activityService';
import { clickhouseActivityReader, withClickHousePaused } from './clickhouseService';
import { withEvalDeletion } from './evalService';
import { ambiguousPlanAccountKeys, planAccounts } from './planAccounts';
import { history } from './historyStore';
import { management } from './managementClient';
import { getSettings } from './settingsStore';
import { clearThinkingTests } from './thinkingTestService';
import { usage } from './usagePoller';
import type { QuotaContext } from './quotaValue';
import { quotaSnapshot } from './quotaSamples';
import type { Handlers } from './ipcHandlers';

/** Longest preset (1 year); a longer renderer-supplied day count returns everything rather than building a huge day set. */
const MAX_BUCKET_DAYS = 365;

/** Live accounts and quota history for implied plan values (quotaValue.ts). */
export const quotaContext = (): QuotaContext => ({
  samples: quotaSnapshot(history.all()),
  credentials: (usage.latest()?.credentials ?? []).map((c) => ({
    id: c.id, authIndex: c.authIndex, provider: c.provider, planLabel: c.plan?.label ?? null,
    windows: c.windows.map((w) => ({ key: w.key, durationMs: w.durationMs, scoped: w.scoped })),
  })),
});

export const activityHandlers = {
  priceCatalog: () => ({ prices: priceCatalog.prices(), info: priceCatalog.info() }),
  driftQuery: (q) => activityRead('driftQuery', q),
  canaryResults: (q) => activityRead('canaryResults', q),
  activityImportState: () => activityImportState(),
  activityPage: (query) => activityRead('page', query),
  activityHistory: () => syncHistory(planAccounts(usage.latest()?.credentials ?? []), quotaContext().credentials),
  activityDay: (day, failedOnly, scope) => activityRead('day', day, failedOnly, scope),
  activityDaySummaries: (scope) => activityRead('daySummaries', scope),
  activityTotals: (projection) => projection === 'planSpend' ? activityRead('planSpend') : activityRead('totalsList'),
  activityThinking: async (q) => {
    const credentials = usage.latest()?.credentials ?? [];
    const lists = await Promise.all(credentials.map(async (c) => {
      try { return (await management.credentialModels(c.name)).map((m) => ({ ...m, provider: c.provider })); }
      catch (error) { console.error('Thinking credential models failed', c.name, error); return []; }
    }));
    return activityRead('thinking', q, lists.flat());
  },
  activityCompare: (q) => activityRead('compare', q, quotaContext()),
  activityPlanMeasurements: async (mode = 'full') => {
    const safeMode = mode === 'fast' || mode === 'refresh' ? mode : 'full';
    const remote = await clickhouseActivityReader.plans(Date.now(), safeMode);
    const credentials = usage.latest()?.credentials ?? [];
    const context = quotaContext();
    const accounts = planAccounts(credentials);
    const ambiguousKeys = ambiguousPlanAccountKeys(credentials);
    const aliases = getSettings().activity.planAccountAliases;
    if (remote.state === 'pending') {
      const local = await activityLog.call('planMeasurements', context, accounts, { state: 'off' }, aliases, ambiguousKeys);
      return { ...local, remotePending: true };
    }
    const result = await activityLog.call('planMeasurements', context, accounts, remote, aliases, ambiguousKeys);
    return { ...result, remotePending: false };
  },
  activityPlanWindows: () => activityLog.call('planWindows', quotaContext()),
  activityWaste: (q) => activityRead('waste', q),
  activityHealth: (scope) => activityRead('health', scope),
  activityCoverage: () => activityRead('coverage'),
  traceQuery: (q) => activityRead('traceQuery', q ?? {}),
  traceAttempts: (q) => activityRead('traceAttempts', q),
  activityBucketSnapshot: (days, includeHeld = true, includeForecast = true) => {
    const n = Math.max(1, Math.floor(Number(days) || 1));
    return activityLog.call('bucketSnapshot', days === null || n > MAX_BUCKET_DAYS ? null : n, includeHeld !== false, includeForecast !== false);
  },
  clearActivity: () => withEvalDeletion(() => clearThinkingTests(() => withClickHousePaused(() => { stopHistory(); return activityLog.call('clear'); }))),
  conversationNames: historyNames,
  moveConversation: (sessionId, authIndex) => management.moveConversation(String(sessionId), String(authIndex)),
} satisfies Partial<Handlers>;
