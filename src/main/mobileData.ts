import { mobileProviderQuotaPools } from './mobileProviderQuotaPools';
import { buildMobileQuotaGraphs } from './mobileQuotaGraphs';
import { addCounts, emptyCounts } from '@shared/activityCounts';
import { rollPastResets } from '@shared/usageWindows';
import { appTimeZone } from '@shared/timeFormat';
import { maskCredential, maskEmails } from '@shared/privacy';
import type { MobileAccount, MobileRange, MobileSnapshot } from '@shared/mobileCompanion';
import { rangeSpan, daysToFetch, floorTo } from '../renderer/src/lib/activityRange';
import type { ActivityBucket, UsageSnapshot } from '@shared/types';
import { history } from './historyStore';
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

export async function mobileQuotaSnapshot() {
  const { forecast } = await activityLog.call('bucketSnapshot', null, false);
  const snapshot = usage.latest();
  const current = snapshot && rollPastResets(snapshot, Date.now());
  return { quotaAt: snapshot?.fetchedAt ?? null, providerQuotaPools: mobileProviderQuotaPools(current, history.all(), forecast) };
}

export async function mobileOverview(range: MobileRange): Promise<MobileSnapshot> {
  const fetchedAt = Date.now();
  const span = rangeSpan(range, fetchedAt, { from: '', to: '' }, null);
  const [{ held: local, forecast }, older] = await Promise.all([
    activityLog.call('bucketSnapshot', daysToFetch(range, span, fetchedAt)),
    clickhouseActivityReader.buckets(span),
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
    snapshot: current, samples, summaries: history.summaries(), observed: history.observed(), forecastBuckets: forecast,
    strategy: snapshot?.strategy ?? settings.proxy.strategy, drainLookbackHours, forecastHours, refreshIntervalSeconds, now: fetchedAt, showEmails,
  });
  return {
    fetchedAt, span,
    quotaAt: snapshot?.fetchedAt ?? null,
    proxyState: proxy.getStatus().state,
    accounts: mobileAccounts(current, showEmails),
    providerQuotaPools: mobileProviderQuotaPools(current, samples, forecast),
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
