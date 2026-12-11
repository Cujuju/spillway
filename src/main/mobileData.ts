import { mobileProviderQuotaPools } from './mobileProviderQuotaPools';
import { buildMobileQuotaGraphs } from './mobileQuotaGraphs';
import { addCounts, emptyCounts } from '@shared/activityCounts';
import { rollPastResets } from '@shared/usageWindows';
import { appTimeZone } from '@shared/timeFormat';
import { maskCredential, maskEmails } from '@shared/privacy';
import type { MobileAccount, MobileRange, MobileSnapshot } from '@shared/mobileCompanion';
import { rangeSpan, daysToFetch, floorTo } from '../renderer/src/lib/activityRange';
import { sessionValues, type SessionValues } from '../renderer/src/lib/poolCapacity';
import type { ActivityBucket, UsageSnapshot } from '@shared/types';
import { history } from './historyStore';
import { quotaContext } from './ipcActivity';
import { activityLog } from './activityService';
import { clickhouseActivityReader } from './clickhouseService';
import { proxy } from './proxySupervisor';
import { getSettings } from './settingsStore';
import { usage } from './usagePoller';

export function mobileAccounts(snapshot: UsageSnapshot | null, showEmails: boolean): MobileAccount[] {
  return (snapshot?.credentials ?? []).filter((c) => !c.disabled && !c.apiKey).map((c) => ({
    id: c.authIndex,
    provider: c.provider,
    label: showEmails ? c.label : maskEmails(c.label),
    plan: c.plan && maskEmails(c.plan.label),
    resetCredits: showEmails ? c.resetCredits : maskCredential(c).resetCredits,
    windows: c.windows.map(({ key, label, usedPercent, resetsAt, status, scoped }) => ({
      key,
      label: c.provider === 'antigravity' && (key === 'ag_summary:gemini-weekly' || key === 'ag_summary:gemini-5h')
        ? `Gemini · ${maskEmails(label)}` : maskEmails(label),
      usedPercent, resetsAt, status, scoped,
    })),
  }));
}

/** Keep providers distinct for prompt token accounting and accounts distinct for filtering. */
export function mobileBuckets(rows: ActivityBucket[], span: MobileSnapshot['span']): ActivityBucket[] {
  const totals = new Map<string, ActivityBucket>();
  for (const row of rows) {
    if (row.start < span.from || row.start > span.to) continue;
    const key = JSON.stringify([row.start, row.wholeDay, row.provider, row.authIndex]);
    let total = totals.get(key);
    if (!total) {
      total = { ...emptyCounts(), start: row.start, wholeDay: row.wholeDay, provider: row.provider, model: '', authIndex: row.authIndex, client: null };
      totals.set(key, total);
    }
    addCounts(total, row);
  }
  return [...totals.values()];
}

/** Plans estimates scan every retained request; reuse them as long as the desktop's hourly forecast refresh does. */
const SESSION_VALUES_MAX_AGE_MS = 3_600_000;
let cachedValues: { key: string; at: number; values: Promise<SessionValues> } | undefined;
// Clearing or importing Activity history changes every estimate.
activityLog.on('reset', () => { cachedValues = undefined; });

/** Session values for pool sizing, rebuilt when the account set changes or history is cleared. */
function mobileSessionValues(): Promise<SessionValues> {
  const context = quotaContext();
  const key = JSON.stringify([context.credentials.map((c) => c.id).sort(), context.samples.length === 0]);
  const now = Date.now();
  if (cachedValues?.key === key && now - cachedValues.at < SESSION_VALUES_MAX_AGE_MS) return cachedValues.values;
  const values = activityLog.call('planWindows', context).then(sessionValues);
  cachedValues = { key, at: now, values };
  values.catch(() => { if (cachedValues?.values === values) cachedValues = undefined; });
  return values;
}

export async function mobileQuotaSnapshot() {
  const values = await mobileSessionValues();
  const snapshot = usage.latest();
  const current = snapshot && rollPastResets(snapshot, Date.now());
  return { quotaAt: snapshot?.fetchedAt ?? null, providerQuotaPools: mobileProviderQuotaPools(current, history.all(), values) };
}

export async function mobileOverview(range: MobileRange): Promise<MobileSnapshot> {
  const fetchedAt = Date.now();
  const span = rangeSpan(range, fetchedAt, { from: '', to: '' }, null);
  const [{ held: local, forecast }, older, values] = await Promise.all([
    activityLog.call('bucketSnapshot', daysToFetch(range, span, fetchedAt)),
    clickhouseActivityReader.buckets(span),
    mobileSessionValues(),
  ]);
  const earliest = local.reduce((min, row) => Math.min(min, row.start), Infinity);
  const boundary = Number.isFinite(earliest) ? floorTo(earliest, 'day') : earliest;
  const archive = older.state === 'ok' ? older.buckets.filter((row) => row.start < boundary) : [];
  const snapshot = usage.latest();
  const current = snapshot && rollPastResets(snapshot, fetchedAt);
  const settings = getSettings();
  const { showEmails, drainLookbackHours, forecastHours, refreshIntervalSeconds } = settings.dashboard;
  const samples = history.all();
  const quotaGraphs = buildMobileQuotaGraphs({
    snapshot: current, samples, summaries: history.summaries(), observed: history.observed(), forecastBuckets: forecast, sessionValues: values,
    strategy: snapshot?.strategy ?? settings.proxy.strategy, drainLookbackHours, forecastHours, refreshIntervalSeconds, now: fetchedAt, showEmails,
  });
  return {
    fetchedAt, span,
    quotaAt: snapshot?.fetchedAt ?? null,
    proxyState: proxy.getStatus().state,
    accounts: mobileAccounts(current, showEmails),
    providerQuotaPools: mobileProviderQuotaPools(current, samples, values),
    ...(quotaGraphs ? { quotaGraphs } : {}),
    theme: settings.general.theme,
    zipCode: settings.activity.zipCode,
    timeZone: appTimeZone(),
    buckets: mobileBuckets([...local, ...archive], span),
    activityAccounts: (snapshot?.credentials ?? []).map((c) => ({
      authIndex: c.authIndex,
      provider: c.provider,
      label: showEmails ? c.label : maskEmails(c.label),
    })),
    olderActivity: older.state === 'ok' ? older.truncated ? 'partial' : archive.length ? 'included' : 'off' : older.state,
  };
}
