import { addCounts, emptyCounts } from '@shared/activityCounts';
import { rollPastResets } from '@shared/usageWindows';
import { antigravityWindowFamily, windowBucket, FIVE_HOUR_MS, WEEK_MS } from '@shared/quotaValue';
import { appTimeZone } from '@shared/timeFormat';
import { maskEmails } from '@shared/privacy';
import type { MobileAccount, MobileProviderQuota, MobileQuotaWindows, MobileRange, MobileSnapshot } from '@shared/mobileCompanion';
import { accountsFor, remainingOf } from '../renderer/src/lib/forecastState';
import { poolShares, preparePoolEvidence } from '../renderer/src/lib/poolCapacity';
import { rangeSpan, daysToFetch, floorTo } from '../renderer/src/lib/activityRange';
import type { ActivityBucket, Credential, HistorySample, UsageSnapshot } from '@shared/types';
import { history } from './historyStore';
import { activityLog } from './activityService';
import { clickhouseActivityReader } from './clickhouseService';
import { proxy } from './proxySupervisor';
import { getSettings } from './settingsStore';
import { usage } from './usagePoller';

export function mobileAccounts(snapshot: UsageSnapshot | null, showEmails: boolean): MobileAccount[] {
  return (snapshot?.credentials ?? []).filter((c) => !c.disabled && !c.apiKey).map((c) => ({
    provider: c.provider,
    label: showEmails ? c.label : maskEmails(c.label),
    plan: c.plan && maskEmails(c.plan.label),
    windows: c.windows.map(({ label, usedPercent, resetsAt, status, scoped }) => ({
      label: maskEmails(label), usedPercent, resetsAt, status, scoped,
    })),
  }));
}

/** Keep providers distinct because prompt token accounting depends on the provider. */
export function mobileBuckets(rows: ActivityBucket[], span: MobileSnapshot['span']): ActivityBucket[] {
  const totals = new Map<string, ActivityBucket>();
  for (const row of rows) {
    if (row.start < span.from || row.start > span.to) continue;
    const key = JSON.stringify([row.start, row.wholeDay, row.provider]);
    let total = totals.get(key);
    if (!total) {
      total = { ...emptyCounts(), start: row.start, wholeDay: row.wholeDay, provider: row.provider, model: '', authIndex: null, client: null };
      totals.set(key, total);
    }
    addCounts(total, row);
  }
  return [...totals.values()];
}

export function mobileQuotaPools(snapshot: UsageSnapshot | null, samples: HistorySample[], buckets: ActivityBucket[]) {
  const credentials = (snapshot?.credentials ?? []).filter((c) => !c.disabled && !c.apiKey);
  const evidence = preparePoolEvidence(samples, buckets);
  const summarize = (group: Credential[], keyFor: (c: Credential) => string | undefined) => {
    const shares = poolShares(samples, group, keyFor, buckets, evidence);
    const accounts = group.flatMap((c) => {
      const key = keyFor(c);
      return key === undefined ? [] : accountsFor([c], key, shares);
    });
    return accounts.length ? { remaining: remainingOf(accounts), accounts: accounts.length } : null;
  };
  const window = (group: Credential[], kind: keyof MobileQuotaWindows) =>
    summarize(group, (c) => c.windows.find((w) => !w.scoped && w.usedPercent !== null && windowBucket(c.provider, w) === kind)?.key);
  const scopedPool = (group: Credential[], family: NonNullable<ReturnType<typeof antigravityWindowFamily>>) => {
    const read = (duration: number | null) => summarize(group, (c) =>
      c.windows.find((w) => w.usedPercent !== null && w.durationMs === duration && antigravityWindowFamily(w.key) === family)?.key);
    const short = read(FIVE_HOUR_MS);
    const long = read(WEEK_MS);
    if (short && long) return short.remaining <= long.remaining ? short : long;
    return short ?? long ?? read(null);
  };
  const windows = (group: Credential[]): MobileQuotaWindows => ({
    fiveHour: window(group, 'fiveHour'), weekly: window(group, 'weekly'),
  });
  const providerQuotaPools: MobileProviderQuota[] = [...new Set(credentials.map((c) => c.provider))].map((provider) => {
    const group = credentials.filter((c) => c.provider === provider);
    const columns = provider === 'antigravity' ? [
      { label: 'Gemini', pool: scopedPool(group, 'gemini') },
      { label: 'Claude & GPT', pool: scopedPool(group, 'thirdParty') },
    ] : [
      { label: '5h', pool: window(group, 'fiveHour') },
      { label: 'Week', pool: window(group, 'weekly') },
    ];
    return { provider, columns };
  });
  return { quotaPools: windows(credentials), providerQuotaPools };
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
  return {
    fetchedAt, span,
    quotaAt: snapshot?.fetchedAt ?? null,
    proxyState: proxy.getStatus().state,
    accounts: mobileAccounts(current, settings.dashboard.showEmails),
    ...mobileQuotaPools(current, history.all(), forecast),
    theme: settings.general.theme,
    zipCode: settings.activity.zipCode,
    timeZone: appTimeZone(),
    buckets: mobileBuckets([...local, ...archive], span),
    olderActivity: older.state === 'ok' ? older.truncated ? 'partial' : archive.length ? 'included' : 'off' : older.state,
  };
}
