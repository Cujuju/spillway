import type { MobileAccountGraph, MobilePastTimelineEntry, MobilePoolLineGraph, MobileQuotaGraphs, MobileSeriesTuple } from '@shared/mobileCompanion';
import { maskEmails } from '@shared/privacy';
import { windowAppliesToModel } from '@shared/quotaValue';
import { HOURS_PER_DAY } from '@shared/settingsSchema';
import type { ActivityBucket, Credential, HistorySample, LimitWindow, ObservedSpan, UsageSnapshot, WindowSummary } from '@shared/types';
import { earlyResetFor, missedReadingGapMs, windowEnd } from '@shared/usageWindows';
import { poolSummary, poolWindowKey, project } from '../renderer/src/lib/forecast';
import { sustainedForecastRate } from '../renderer/src/lib/forecastRate';
import { pastTimeline, windowStart, type PastEntry } from '../renderer/src/lib/pastTimeline';
import { poolShares, preparePoolEvidence } from '../renderer/src/lib/poolCapacity';
import { drainSeries, pastSeries, type SeriesPoint } from '../renderer/src/lib/poolHistory';
import { appendLivePoint, dashboardProviders, durationChoices, lengthLineId, scopedChoices, scopedLineId } from '../renderer/src/lib/poolWindows';
import { localHourStart, rhythmProfile } from '../renderer/src/lib/rhythmProfile';

const MAX_FORECAST_HOURS = 14 * HOURS_PER_DAY;
const MS_PER_SECOND = 1000;
const FULL_PERCENT = 100;
const TENTHS_PER_UNIT = 10;
const WHOLE_HISTORY = Number.NEGATIVE_INFINITY;
const WHOLE_SHARE = { share: 1, cost: {} };
const ANTIGRAVITY_LEGACY_WINDOWS = [
  ['ag_summary:gemini', 'ag_gemini'],
  ['ag_summary:3p', 'ag_claude'],
] as const;

function antigravityGroupPrefix(key: string): string | undefined {
  return key.match(/^(ag_summary:.+)-(?:5h|weekly)$/)?.[1]
    ?? ANTIGRAVITY_LEGACY_WINDOWS.find(([, legacy]) => legacy === key)?.[0];
}

function seriesTuples(points: SeriesPoint[]): MobileSeriesTuple[] {
  const rounded = points.map(({ t, remaining }): MobileSeriesTuple => [t, Math.round(remaining * TENTHS_PER_UNIT) / TENTHS_PER_UNIT]);
  return rounded.filter(([, value], i) => value !== rounded[i - 1]?.[1] || value !== rounded[i + 1]?.[1]);
}

const hasReading = (w: LimitWindow) => w.key !== '' && w.usedPercent !== null;
const durationWindow = (windows: LimitWindow[], durationMs: number | null) =>
  windows.find((w) => !w.scoped && w.durationMs === durationMs && hasReading(w));

/** Align forecast inputs by duration when a provider's window keys differ across accounts. */
function alignPoolWindows(group: Credential[], samples: HistorySample[], summaries: WindowSummary[], scoped: boolean) {
  const originalByAlias = new Map<string, string>();
  const aliasByOriginal = new Map<string, string>();
  let mixed = false;
  const aliases = new Map((scoped ? [] : group).map((c) => {
    const durations = new Set<number>();
    const windows = new Map<string, string>();
    for (const w of c.windows) {
      let name = `window:${w.key}`;
      if (!w.scoped && w.durationMs !== null && hasReading(w) && !durations.has(w.durationMs)) {
        name = lengthLineId(String(w.durationMs));
        durations.add(w.durationMs);
      }
      mixed ||= (originalByAlias.get(name) ?? w.key) !== w.key || (aliasByOriginal.get(w.key) ?? name) !== name;
      originalByAlias.set(name, w.key);
      aliasByOriginal.set(w.key, name);
      windows.set(w.key, name);
    }
    return [c.id, windows] as const;
  }));
  const rename = (id: string, key: string) => mixed && aliases.has(id) ? (aliases.get(id)!.get(key) ?? `window:${key}`) : key;
  const renameValues = (id: string, values: Record<string, number>) =>
    mixed ? Object.fromEntries(Object.entries(values).map(([key, value]) => [rename(id, key), value])) : values;
  if (!mixed) return { group, samples, summaries, rename, renameValues };
  const readings = (field: HistorySample['used']) =>
    Object.fromEntries(Object.entries(field).map(([id, values]) => [id, renameValues(id, values)]));
  return {
    group: group.map((c) => ({ ...c, windows: c.windows.map((w) => ({ ...w, key: rename(c.id, w.key) })) })),
    samples: samples.map(({ at, used, resets, observed }) => ({
      at, used: readings(used), ...(resets && { resets: readings(resets) }), ...(observed && { observed: readings(observed) }),
    })),
    summaries: summaries.map((s) => ({ ...s, key: rename(s.credentialId, s.key) })),
    rename, renameValues,
  };
}

function timelineEntry(entry: PastEntry, durationMs: number | null): MobilePastTimelineEntry {
  if (entry.kind === 'idle') return entry;
  const { peak, exhaustedAt, endedAt, firstSampleAt, lastSampleAt } = entry.summary;
  return {
    kind: 'window', from: windowStart(entry.summary, durationMs), to: windowEnd(entry.summary),
    peak, exhaustedAt, endedAt, firstSampleAt, lastSampleAt,
  };
}

export function buildMobileQuotaGraphs({
  snapshot, samples, summaries, observed, forecastBuckets, strategy, drainLookbackHours, forecastHours, refreshIntervalSeconds, now, showEmails,
}: {
  snapshot: UsageSnapshot | null;
  samples: HistorySample[];
  summaries: WindowSummary[];
  observed: ObservedSpan[];
  forecastBuckets: ActivityBucket[];
  strategy: string;
  drainLookbackHours: number;
  forecastHours: number;
  refreshIntervalSeconds: number;
  now: number;
  showEmails: boolean;
}): MobileQuotaGraphs | undefined {
  if (!snapshot) return undefined;
  const credentials = snapshot.credentials.filter((c) => !c.disabled && !c.apiKey);
  if (!credentials.length) return undefined;

  const hour = localHourStart(now);
  const evidence = preparePoolEvidence(samples, forecastBuckets, hour);
  const groups = dashboardProviders(credentials).map(({ id }) => credentials.filter((c) => c.provider === id));
  const durations = durationChoices(groups).map(({ value, label }) => ({ value, label: maskEmails(label), durationMs: Number(value) }));
  const pools = groups.flatMap((group) => {
    const provider = group[0]!.provider;
    const windows = group.flatMap((c) => c.windows);
    const lines = [
      ...durations.map(({ value, label, durationMs }) => ({
        id: lengthLineId(value), key: durationWindow(windows, durationMs)?.key, scoped: false, label, durationMs,
      })),
      ...scopedChoices(group).map(({ value, label }) => ({
        id: scopedLineId(value), key: value, scoped: true, label: maskEmails(label),
        durationMs: windows.find((w) => w.scoped && w.key === value)?.durationMs ?? null,
      })),
    ];
    const contexts = new Map<string, ReturnType<typeof contextFor>>();
    function contextFor(groupPrefix: string | undefined, originalKey: string, scoped: boolean) {
      const legacy = ANTIGRAVITY_LEGACY_WINDOWS.find(([prefix]) => prefix === groupPrefix)?.[1];
      const groupKeys = groupPrefix ? [`${groupPrefix}-5h`, `${groupPrefix}-weekly`, legacy] : undefined;
      const accounts = groupKeys ? group.map((c) => ({
        ...c, windows: c.windows.filter((w) => groupKeys.includes(w.key)).map((w) => ({ ...w, scoped: false })),
      })) : group;
      const buckets = groupKeys ? forecastBuckets.filter((b) => b.provider === provider && windowAppliesToModel(provider, originalKey, b.model)) : forecastBuckets;
      const poolEvidence = groupKeys ? preparePoolEvidence(samples, buckets, hour) : evidence;
      const view = alignPoolWindows(accounts, samples, summaries, scoped);
      const rhythm = rhythmProfile(buckets, provider, hour);
      function sharesFor(key: string) {
        const select = (c: Credential) => c.windows.find((w) => hasReading(w) && view.rename(c.id, w.key) === key)?.key;
        // Keep capacity estimates in the provider's original keys, as in the quota table.
        const original = poolShares(samples, accounts, select, buckets, poolEvidence);
        const shares = new Map([...original].map(([id, share]) => [id, { ...share, cost: view.renameValues(id, share.cost) }]));
        const windowKeys = [...new Set(accounts.flatMap((c) => shares.has(c.id) ? [select(c)!] : []))];
        return { shares, windowKeys };
      }
      const anchorKey = scoped && !groupKeys ? null : poolWindowKey(view.group);
      const anchor = anchorKey ? sharesFor(anchorKey) : null;
      return { view, rhythm, anchorKey, anchor, sharesFor };
    }
    return lines.flatMap(({ key: originalKey, ...line }): MobilePoolLineGraph[] => {
      if (!originalKey) return [];
      const groupPrefix = provider === 'antigravity' ? antigravityGroupPrefix(originalKey) : undefined;
      const contextKey = `${groupPrefix ?? ''}:${line.scoped}`;
      const context = contexts.get(contextKey) ?? contextFor(groupPrefix, originalKey, line.scoped);
      contexts.set(contextKey, context);
      const { view, rhythm, anchorKey, anchor, sharesFor } = context;
      const key = line.scoped ? originalKey : durationWindow(view.group.flatMap((c) => c.windows), line.durationMs)?.key;
      if (!key) return [];
      const { shares, windowKeys } = (key === anchorKey ? anchor : null) ?? sharesFor(key);
      const summary = poolSummary(view.group, key, shares);
      if (!summary.accounts) return [];
      const rate = sustainedForecastRate(view.samples, view.summaries, view.group, key, shares, anchorKey, anchor?.shares ?? null, now, drainLookbackHours, rhythm);
      const projection = project(view.group, key, rate ?? 0, now, MAX_FORECAST_HOURS, strategy, shares, rhythm);
      const past = appendLivePoint(pastSeries(view.samples, view.group, key, WHOLE_HISTORY, shares), now, summary.remaining);
      return [{
        ...line, provider, windowKeys, remaining: summary.remaining,
        past: seriesTuples(past), future: seriesTuples(projection.points),
        drain: seriesTuples(drainSeries(view.samples, shares, key, WHOLE_HISTORY)),
      }];
    });
  });

  const maxGapMs = missedReadingGapMs(refreshIntervalSeconds * MS_PER_SECOND);
  const accounts = credentials.flatMap((c): MobileAccountGraph[] => {
    const windows = c.windows.filter((w): w is LimitWindow & { usedPercent: number } => !w.scoped && w.usedPercent !== null)
      .sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0));
    if (!windows.length) return [];
    const shares = new Map([[c.id, WHOLE_SHARE]]);
    return [{
      id: c.authIndex, provider: c.provider,
      label: showEmails ? c.label : maskEmails(c.label),
      plan: c.plan && maskEmails(c.plan.label),
      windows: windows.map(({ key, label, durationMs, usedPercent }, index) => {
        const past = appendLivePoint(pastSeries(samples, [c], key, WHOLE_HISTORY, shares), now, Math.max(0, FULL_PERCENT - usedPercent));
        const mine = (entry: WindowSummary | ObservedSpan) => entry.credentialId === c.id && entry.key === key;
        return {
          key, label: maskEmails(label), durationMs, past: seriesTuples(past),
          ...(index === 0 && { pastTimeline: pastTimeline(summaries.filter(mine), observed.filter(mine), durationMs, now, maxGapMs)
            .map((entry) => timelineEntry(entry, durationMs)),
          }),
        };
      }),
    }];
  });

  const readAt = Date.parse(snapshot.fetchedAt);
  const earlyResets = credentials.flatMap((c) => c.windows.flatMap((w) => {
    const er = earlyResetFor(samples, c.id, w.key, w.resetsAt, readAt, now);
    return er ? [{
      t: er.detectedAt, provider: c.provider, accountId: c.authIndex, windowKey: w.key, label: maskEmails(w.label),
      aheadByMs: er.aheadByMs, newResetAt: er.newResetAt,
    }] : [];
  }));
  return { now, drainLookbackHours, forecastHours, maxGapMs, durations, pools, accounts, earlyResets };
}
