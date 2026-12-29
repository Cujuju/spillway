import { QUOTA_HISTORY_DAYS } from '@shared/planValue';
import type { HistorySample, ObservedSpan, WindowSummary } from '@shared/types';
import { sameReset, samplePlan } from '@shared/usageWindows';
import { pruneObserved, pruneSummaries } from './windowSummaries';

/** Sample retention: longest forecast lookback plus the chart's past range. */
export const HISTORY_RETENTION_MS = QUOTA_HISTORY_DAYS * 24 * 60 * 60_000;
export interface TransferHistory { samples: HistorySample[]; summaries: WindowSummary[]; observed: ObservedSpan[] }
const earliest = (a: number | null, b: number | null): number | null => a === null ? b : b === null ? a : Math.min(a, b);
const pairKey = (s: { credentialId: string; key: string }) => JSON.stringify([s.credentialId, s.key]);

export function mergeHistory(a: TransferHistory, b: TransferHistory, now = Date.now()): TransferHistory {
  const byTime = new Map<string, HistorySample>();
  for (const s of [...a.samples, ...b.samples]) {
    const prev = byTime.get(s.at);
    const mergeReadings = (left: HistorySample['used'], right: HistorySample['used']) => {
      const out: HistorySample['used'] = {};
      for (const readings of [left, right]) for (const [id, windows] of Object.entries(readings)) {
        for (const [key, value] of Object.entries(windows)) (out[id] ??= {})[key] = Math.max(out[id]?.[key] ?? -Infinity, value);
      }
      return out;
    };
    const mergedUsed = mergeReadings(prev?.used ?? {}, s.used);
    const mergedPlans = (prev?.plans || s.plans) ? { ...prev?.plans, ...s.plans } : undefined;
    const windowPlans: NonNullable<HistorySample['windowPlans']> = {};
    if (prev ? (prev.plans || s.plans || prev.windowPlans || s.windowPlans) : s.windowPlans) {
      for (const [id, wins] of Object.entries(mergedUsed)) {
        for (const key of Object.keys(wins)) {
          const leftUsed = prev?.used[id]?.[key];
          const rightUsed = s.used[id]?.[key];
          const winner = rightUsed !== undefined && (leftUsed === undefined || rightUsed >= leftUsed) ? s : prev;
          const plan = samplePlan(winner, id, key);
          if (plan !== mergedPlans?.[id]) (windowPlans[id] ??= {})[key] = plan ?? '';
        }
      }
    }
    byTime.set(s.at, { at: s.at,
      ...((prev?.accounts || s.accounts) ? { accounts: { ...prev?.accounts, ...s.accounts } } : {}),
      used: mergedUsed,
      ...((prev?.resets || s.resets) ? { resets: mergeReadings(prev?.resets ?? {}, s.resets ?? {}) } : {}),
      ...((prev?.observed || s.observed) ? { observed: mergeReadings(prev?.observed ?? {}, s.observed ?? {}) } : {}),
      ...(mergedPlans ? { plans: mergedPlans } : {}),
      ...(Object.keys(windowPlans).length ? { windowPlans } : {}) });
  }
  const samples = [...byTime.values()].filter((s) => Date.parse(s.at) >= now - HISTORY_RETENTION_MS)
    .sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  const summaries: WindowSummary[] = [];
  const windows = [...a.summaries, ...b.summaries].sort((x, y) =>
    pairKey(x).localeCompare(pairKey(y)) || x.firstSampleAt - y.firstSampleAt || x.resetAt - y.resetAt,
  );
  for (const s of windows) {
    const prev = summaries.at(-1);
    // Order chronologically within each pair so reset jitter cannot collapse two distinct in-place cycles.
    if (prev && pairKey(prev) === pairKey(s) && sameReset(prev.resetAt, s.resetAt)
      && (prev.endedAt === null || s.firstSampleAt < prev.endedAt)
      && (s.endedAt === null || prev.firstSampleAt < s.endedAt)) {
      summaries[summaries.length - 1] = { ...prev, resetAt: Math.min(prev.resetAt, s.resetAt),
        firstSampleAt: Math.min(prev.firstSampleAt, s.firstSampleAt),
        lastSampleAt: Math.max(prev.lastSampleAt, s.lastSampleAt), peak: Math.max(prev.peak, s.peak),
        endedAt: earliest(prev.endedAt, s.endedAt), exhaustedAt: earliest(prev.exhaustedAt, s.exhaustedAt) };
    } else summaries.push({ ...s });
  }
  const observed: ObservedSpan[] = [];
  const spans = [...a.observed, ...b.observed].sort((x, y) => pairKey(x).localeCompare(pairKey(y)) || x.from - y.from);
  for (const s of spans) {
    const prev = observed.at(-1);
    if (prev && pairKey(prev) === pairKey(s) && s.from <= prev.to) prev.to = Math.max(prev.to, s.to);
    else observed.push({ ...s });
  }
  return { samples, summaries: pruneSummaries(summaries, now).sort((x, y) => x.firstSampleAt - y.firstSampleAt),
    observed: pruneObserved(observed, now) };
}
