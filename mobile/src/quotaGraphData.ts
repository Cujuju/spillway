import type { QuotaMarker, QuotaSeries } from '@/components/QuotaChart';
import { compactDuration, dateTime, dayTime } from '@/lib/format';
import type { SeriesPoint } from '@/lib/poolHistory';
import { lengthLineId, valueAt } from '@/lib/poolWindows';
import type { MobileAccountGraph, MobilePastTimelineEntry, MobilePoolLineGraph, MobileQuotaGraphs, MobileQuotaMarker, MobileSeriesTuple } from '@shared/mobileCompanion';
import { orderProviders } from '@shared/mobileQuotaActivity';
import { RESET_GLYPH } from '@shared/resetTime';

export const HOURS_PER_DAY = 24;
export const HOUR_MS = 3_600_000;
export const FIVE_HOUR_MS = 5 * HOUR_MS;
export const WEEK_MS = 7 * HOURS_PER_DAY * HOUR_MS;
export const FORECAST_HOUR_CHOICES = [4, 8, HOURS_PER_DAY, 3 * HOURS_PER_DAY, 7 * HOURS_PER_DAY, 14 * HOURS_PER_DAY] as const;
export const POOL_FULL = 100;
export const MIN_DRAIN_AXIS = 5;
export const DRAIN_HEADROOM = 1.2;

const SHORTER_WINDOW_COLORS = ['var(--color-accent)', 'var(--color-amber)', 'var(--color-green)'];
const EARLY_RESET_LABEL = `${RESET_GLYPH} Early reset`;

export interface MobileChartWindowOption {
  value: string;
  label: string;
  scoped: boolean;
  providers: string[];
}

export function forecastLengthLabel(hours: number): string {
  return hours % HOURS_PER_DAY ? `${hours}h` : `${hours / HOURS_PER_DAY}d`;
}

export function forecastOptionLabel(hours: number): string {
  const inDays = hours % HOURS_PER_DAY === 0;
  const length = inDays ? hours / HOURS_PER_DAY : hours;
  return `Next ${length} ${inDays ? 'day' : 'hour'}${length === 1 ? '' : 's'}`;
}

export function tuplesToPoints(tuples: readonly MobileSeriesTuple[]): SeriesPoint[] {
  return tuples.map(([t, remaining]) => ({ t, remaining }));
}

export function sliceProjection(tuples: readonly MobileSeriesTuple[], now: number, forecastHours: number): SeriesPoint[] {
  const end = now + forecastHours * HOUR_MS;
  const afterEnd = tuples.findIndex(([t]) => t > end);
  if (afterEnd === -1) return tuplesToPoints(tuples);

  const points = tuplesToPoints(tuples.slice(0, afterEnd));
  const last = points.at(-1);
  if (last && last.t < end) {
    const [t, remaining] = tuples[afterEnd]!;
    points.push({ t: end, remaining: valueAt([last, { t, remaining }], end)! });
  }
  return points;
}

export function drainAxisMax(peak: number): number {
  return Math.max(MIN_DRAIN_AXIS, Math.ceil(peak * DRAIN_HEADROOM));
}

export function durationLineId(graphs: MobileQuotaGraphs | undefined, durationMs: number): string | null {
  if (!graphs) return null;
  const duration = graphs.durations.find((d) => d.durationMs === durationMs && graphs.pools.some((line) => line.id === lengthLineId(d.value)));
  return duration ? lengthLineId(duration.value) : null;
}

function orderPoolLines(lines: MobilePoolLineGraph[], providerOrder?: readonly string[]): MobilePoolLineGraph[] {
  const providers = orderProviders([...new Set(lines.map((line) => line.provider))], providerOrder);
  const rank = new Map(providers.map((provider, index) => [provider, index]));
  return lines.sort((a, b) => rank.get(a.provider)! - rank.get(b.provider)!);
}

export function poolLinesFor(
  graphs: MobileQuotaGraphs | undefined, lineId: string | null, providerFilter: string | null, providerOrder?: readonly string[],
): MobilePoolLineGraph[] {
  const lines = (graphs?.pools ?? []).filter((line) =>
    line.id === lineId && (!providerFilter || providerFilter === 'all' || line.provider === providerFilter));
  return orderPoolLines(lines, providerOrder);
}

export function availableGraphWindows(
  graphs: MobileQuotaGraphs | undefined, providerFilter: string | null, providerOrder?: readonly string[],
): MobileChartWindowOption[] {
  if (!graphs) return [];
  const durations = graphs.durations.flatMap(({ value: duration, label }): MobileChartWindowOption[] => {
    const value = lengthLineId(duration);
    const providers = [...new Set(poolLinesFor(graphs, value, providerFilter, providerOrder).map((line) => line.provider))];
    return providers.length ? [{ value, label, scoped: false, providers }] : [];
  });
  const scopedLines = orderPoolLines(graphs.pools.filter((line) =>
    line.scoped && (!providerFilter || providerFilter === 'all' || line.provider === providerFilter)), providerOrder);
  const scoped = new Map<string, MobileChartWindowOption>();
  for (const { id, label, provider } of scopedLines) {
    const option = scoped.get(id) ?? { value: id, label, scoped: true, providers: [] };
    if (!option.providers.includes(provider)) option.providers.push(provider);
    scoped.set(id, option);
  }
  return [...durations, ...scoped.values()];
}

export function defaultGraphLineId(windows: readonly MobileChartWindowOption[]): string | null {
  return windows.filter((w) => !w.scoped).at(-1)?.value ?? windows[0]?.value ?? null;
}

export function buildPoolChartSeries(
  lines: readonly MobilePoolLineGraph[], mode: 'remaining' | 'drain', now: number, forecastHours: number,
  colorOf: (provider: string) => string, labelOf: (provider: string) => string,
): QuotaSeries[] {
  return lines.map((line) => ({
    id: line.provider,
    label: labelOf(line.provider),
    color: colorOf(line.provider),
    past: tuplesToPoints(mode === 'remaining' ? line.past : line.drain),
    future: mode === 'remaining' ? sliceProjection(line.future, now, forecastHours) : undefined,
  }));
}

function accountWindowColor(index: number, providerColor: string): string {
  return index === 0 ? providerColor : SHORTER_WINDOW_COLORS[(index - 1) % SHORTER_WINDOW_COLORS.length]!;
}

export function buildAccountChartSeries(account: MobileAccountGraph, providerColor: string): QuotaSeries[] {
  return account.windows.map((w, index) => ({
    id: w.key, label: w.label, color: accountWindowColor(index, providerColor), past: tuplesToPoints(w.past),
  }));
}

export function earlyResetMarkersForLines(
  graphs: MobileQuotaGraphs | undefined, lines: readonly MobilePoolLineGraph[], colorOf: (provider: string) => string,
): QuotaMarker[] {
  if (!graphs) return [];
  return graphs.earlyResets.flatMap((marker) => {
    const window = graphs.accounts.find((account) => account.id === marker.accountId)?.windows.find((w) => w.key === marker.windowKey);
    const matches = lines.some((line) => line.provider === marker.provider && line.windowKeys.includes(marker.windowKey)
      && (line.scoped || line.durationMs === null || !window || line.durationMs === window.durationMs));
    return matches ? [{ t: marker.t, label: EARLY_RESET_LABEL, color: colorOf(marker.provider) }] : [];
  });
}

export function earlyResetMarkersForAccount(
  graphs: MobileQuotaGraphs | undefined, account: MobileAccountGraph, providerColor: string,
): QuotaMarker[] {
  return (graphs?.earlyResets ?? []).flatMap((marker) => {
    if (marker.accountId !== account.id) return [];
    const index = account.windows.findIndex((w) => w.key === marker.windowKey);
    return index === -1 ? [] : [{ t: marker.t, label: EARLY_RESET_LABEL, color: accountWindowColor(index, providerColor) }];
  });
}

export function earlyResetBannerItems(graphs: MobileQuotaGraphs | undefined, providerFilter: string | null): MobileQuotaMarker[] {
  return (graphs?.earlyResets ?? []).filter((marker) => providerFilter === null || providerFilter === 'all' || marker.provider === providerFilter);
}

export function pastWindowOutcome(entry: Extract<MobilePastTimelineEntry, { kind: 'window' }>): string {
  if (entry.exhaustedAt === null) return 'Never ran out';
  const ended = entry.endedAt === null ? 'reset' : 'it ended';
  return `Ran out ${dayTime(entry.exhaustedAt)} · ${compactDuration(entry.to - entry.exhaustedAt)} before ${ended}`;
}

export function pastWindowCoverage(entry: Extract<MobilePastTimelineEntry, { kind: 'window' }>, maxGapMs: number): string[] {
  return [
    entry.firstSampleAt - entry.from > maxGapMs ? `tracked from ${dateTime(entry.firstSampleAt)}` : null,
    entry.to - entry.lastSampleAt > maxGapMs ? `last reading ${dateTime(entry.lastSampleAt)}` : null,
  ].filter((note) => note !== null);
}

export function idleStretchNote(entry: Extract<MobilePastTimelineEntry, { kind: 'idle' }>, maxGapMs: number): string {
  const duration = entry.to - entry.from;
  if (!isIdleUntracked(entry, maxGapMs)) return `No use for ${compactDuration(duration)}`;
  if (entry.trackedMs <= maxGapMs) return `Not tracked for ${compactDuration(duration)}`;
  return `No use in ${compactDuration(entry.trackedMs)} tracked · ${compactDuration(duration - entry.trackedMs)} not tracked`;
}

export function isIdleUntracked(entry: Extract<MobilePastTimelineEntry, { kind: 'idle' }>, maxGapMs: number): boolean {
  return entry.to - entry.from - entry.trackedMs > maxGapMs;
}
