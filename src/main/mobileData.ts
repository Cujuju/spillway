import { mobileProviderQuotaPools, providerQuotas, quotaPoolRows, type QuotaPoolRow } from './mobileProviderQuotaPools';
import { buildMobileQuotaGraphs } from './mobileQuotaGraphs';
import { buildEarlyResetAlert } from '@shared/earlyResets';
import { addCounts, emptyCounts } from '@shared/activityCounts';
import { exhaustedBlocker, rollPastResets } from '@shared/usageWindows';
import { appTimeZone } from '@shared/timeFormat';
import { maskCredential, maskEmails } from '@shared/privacy';
import type { OlderBuckets, OlderRead } from '@shared/activityOlder';
import { MOBILE_INPUT_DEADLINE_MS, type MobileAccount, type MobileRange, type MobileSnapshot } from '@shared/mobileCompanion';
import { rangeSpan, daysToFetch, floorTo } from '../renderer/src/lib/activityRange';
import { localHourStart } from '../renderer/src/lib/rhythmProfile';
import { NO_SESSION_VALUES, sessionValues, type SessionValues } from '../renderer/src/lib/poolCapacity';
import { zipCoordinates } from '../renderer/src/lib/zipCoordinates';
import type { ActivityBucket, ActivityBucketSnapshot, UsageSnapshot } from '@shared/types';
import { LastKnownReads } from './lastKnownRead';
import { earlyResets } from './earlyResetStore';
import { history } from './historyStore';
import { quotaContext } from './ipcActivity';
import { activityLog } from './activityService';
import { clickhouseActivityReader } from './clickhouseService';
import { proxy } from './proxySupervisor';
import { getSettings } from './settingsStore';
import { usage } from './usagePoller';
import { watchQuota } from './watchQuota';

export function mobileAccounts(snapshot: UsageSnapshot | null, showEmails: boolean): MobileAccount[] {
  return (snapshot?.credentials ?? []).filter((c) => !c.disabled && !c.apiKey).map((c) => ({
    id: c.authIndex,
    provider: c.provider,
    label: showEmails ? c.label : maskEmails(c.label),
    plan: c.plan && maskEmails(c.plan.label),
    resetCredits: showEmails ? c.resetCredits : maskCredential(c).resetCredits,
    windows: c.windows.map((w) => {
      const { key, label, usedPercent, resetsAt, status, scoped, durationMs } = w;
      const capped = exhaustedBlocker(w, c.windows, c.provider) !== null;
      return {
        key,
        label: c.provider === 'antigravity' && (key === 'ag_summary:gemini-weekly' || key === 'ag_summary:gemini-5h')
          ? `Gemini · ${maskEmails(label)}` : maskEmails(label),
        usedPercent, resetsAt, status, scoped, durationMs,
        ...(capped ? { capped: true } : {}),
      };
    }),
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
const sessionReads = new LastKnownReads<SessionValues>({ deadlineMs: MOBILE_INPUT_DEADLINE_MS, maxAgeMs: SESSION_VALUES_MAX_AGE_MS });
const bucketReads = new LastKnownReads<ActivityBucketSnapshot>({ deadlineMs: MOBILE_INPUT_DEADLINE_MS });
const olderReads = new LastKnownReads<OlderRead<OlderBuckets>>({ deadlineMs: MOBILE_INPUT_DEADLINE_MS });
activityLog.on('reset', () => {
  sessionReads.clear();
  bucketReads.clear();
  quotaView = undefined;
});

type QuotaInputs = Parameters<typeof buildMobileQuotaGraphs>[0];
/** Building takes hundreds of milliseconds on the main thread; until then only the graphs' live end point falls behind. */
const QUOTA_VIEW_MAX_AGE_MS = 60_000;
let quotaView: { key: unknown[]; at: number; poolRows: QuotaPoolRow[]; quotaGraphs: ReturnType<typeof buildMobileQuotaGraphs> } | undefined;

/** Pool rows and graphs, built again once any input changes. */
function currentQuotaView(inputs: QuotaInputs) {
  const { now, snapshot, forecastBuckets, ...others } = inputs;
  const hour = localHourStart(now);
  // These two are new objects on every request. The running hour's bucket grows with each one and barely moves the forecast.
  const key = [JSON.stringify([snapshot, hour, forecastBuckets.filter((b) => b.start < hour)]), ...Object.values(others)];
  const age = quotaView ? now - quotaView.at : -1;
  if (!quotaView || age < 0 || age >= QUOTA_VIEW_MAX_AGE_MS || key.some((part, i) => part !== quotaView!.key[i])) {
    quotaView = { key, at: now, poolRows: quotaPoolRows(snapshot, inputs.samples, inputs.sessionValues), quotaGraphs: buildMobileQuotaGraphs(inputs) };
  }
  return quotaView;
}

/** Session values for pool sizing, rebuilt when the account set changes or history is cleared. */
function sessionRead() {
  const context = quotaContext();
  const key = JSON.stringify([context.credentials.map((c) => c.id).sort(), context.samples.length === 0]);
  return { key, start: () => activityLog.call('planWindows', context).then(sessionValues) };
}

export async function mobileQuotaSnapshot() {
  const { key, start } = sessionRead();
  const values = await sessionReads.current(key, start);
  const now = Date.now();
  const snapshot = usage.latest();
  const current = snapshot && rollPastResets(snapshot, now);
  const samples = history.all();
  const earlyReset = buildEarlyResetAlert(earlyResets.active(current, samples, now));
  return {
    quotaAt: snapshot?.fetchedAt ?? null,
    providerQuotaPools: mobileProviderQuotaPools(current, samples, values),
    ...(earlyReset ? { earlyReset } : {}),
  };
}

/** The ZIP's point, so phones needn't carry the Census table. */
async function zipPoint(zip: string): Promise<Pick<MobileSnapshot, 'coordinates'>> {
  const coordinates = await zipCoordinates(zip).catch((e: unknown) => {
    console.error('[mobile] ZIP lookup failed:', e);
    return null;
  });
  return coordinates ? { coordinates } : {};
}

export async function mobileOverview(range: MobileRange): Promise<MobileSnapshot> {
  const fetchedAt = Date.now();
  const span = rangeSpan(range, fetchedAt, { from: '', to: '' }, null);
  const days = daysToFetch(range, span, fetchedAt);
  const { key, start } = sessionRead();
  const [activity, olderRead, poolEstimates] = await Promise.all([
    bucketReads.bounded(String(days), () => activityLog.call('bucketSnapshot', days)),
    olderReads.bounded(range, () => clickhouseActivityReader.buckets(span)),
    sessionReads.bounded(key, start),
  ]);
  const { held: local, forecast } = activity.value ?? { held: [], forecast: [] };
  const older = olderRead.value ?? { state: 'unavailable' };
  const values = poolEstimates.value ?? NO_SESSION_VALUES;
  const earliest = local.reduce((min, row) => Math.min(min, row.start), Infinity);
  const boundary = Number.isFinite(earliest) ? floorTo(earliest, 'day') : earliest;
  const archive = older.state === 'ok' ? older.buckets.filter((row) => row.start < boundary) : [];
  const olderActivity = older.state === 'ok' ? older.truncated ? 'partial' : archive.length ? 'included' : 'off' : older.state;
  const delayed: MobileSnapshot['delayed'] = {};
  if (activity.delay) delayed.activity = activity.delay;
  if (olderRead.delay && olderActivity !== 'off') {
    delayed.olderActivity = olderActivity === 'unavailable' ? { state: 'unavailable' } : olderRead.delay;
  }
  if (poolEstimates.delay) delayed.poolEstimates = poolEstimates.delay;
  const snapshot = usage.latest();
  const current = snapshot && rollPastResets(snapshot, fetchedAt);
  const settings = getSettings();
  const { showEmails, drainLookbackHours, forecastHours, refreshIntervalSeconds } = settings.dashboard;
  const { poolRows, quotaGraphs } = currentQuotaView({
    snapshot: current, samples: history.all(), summaries: history.summaries(), observed: history.observed(), forecastBuckets: forecast, sessionValues: values,
    strategy: snapshot?.strategy ?? settings.proxy.strategy, drainLookbackHours, forecastHours, refreshIntervalSeconds, now: fetchedAt, showEmails,
  });
  return {
    fetchedAt, span,
    ...(Object.keys(delayed).length ? { delayed } : {}),
    quotaAt: snapshot?.fetchedAt ?? null,
    proxyState: proxy.getStatus().state,
    accounts: mobileAccounts(current, showEmails),
    providerQuotaPools: providerQuotas(poolRows),
    watch: watchQuota(poolRows, { quotaAt: snapshot?.fetchedAt ?? null, theme: settings.general.theme, showEmails }),
    ...(quotaGraphs ? { quotaGraphs } : {}),
    theme: settings.general.theme,
    zipCode: settings.activity.zipCode,
    ...await zipPoint(settings.activity.zipCode),
    timeZone: appTimeZone(),
    buckets: mobileBuckets([...local, ...archive], span),
    activityAccounts: (snapshot?.credentials ?? []).map((c) => ({
      authIndex: c.authIndex,
      provider: c.provider,
      label: showEmails ? c.label : maskEmails(c.label),
    })),
    olderActivity,
    dismissedEarlyResets: earlyResets.list(),
  };
}
