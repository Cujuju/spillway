import { localDay } from '@shared/activityCounts';
import { windowBucket, type QuotaWindowEstimate, type QuotaWindowSummary } from '@shared/quotaValue';
import type { HistorySample } from '@shared/types';
import type { Db } from './activityDb';
import type { AccountSpend, SpendEvent } from './quotaSpend';
import { loadSpendByAuth } from './retainedSpend';
import { oldestRetainedDay } from './requestPrune';
import { estimateClaudeSevenDayNonFable, estimateWindow, FABLE_WEEKLY_KEY, type DatedSample } from './quotaWindowEstimate';

export { planReachForCombo } from '@shared/quotaValue';

const FABLE_FIVE_HOUR_KEY = 'five_hour_fable';

export interface QuotaCredentialContext {
  id: string; authIndex: string; provider: string; planLabel: string | null;
  windows: { key: string; durationMs: number | null; scoped: boolean }[];
}
export interface QuotaContext { samples: HistorySample[]; credentials: QuotaCredentialContext[] }

/** Merges live `cred.windows` with keys observed in `samples` so expired or not-yet-polled accounts still compute Plan Reach. */
function windowsForCredential(
  cred: QuotaCredentialContext,
  samples: readonly DatedSample[],
): { key: string; durationMs: number | null; scoped: boolean }[] {
  const byKey = new Map(cred.windows.map((w) => [w.key, w]));
  for (const { sample } of samples) {
    const used = sample.used[cred.id];
    if (!used) continue;
    for (const key of Object.keys(used)) {
      if (byKey.has(key)) continue;
      const unscoped = key === 'five_hour' || key === 'seven_day' || key === 'primary' || key === 'secondary';
      byKey.set(key, { key, durationMs: null, scoped: !unscoped });
    }
  }
  return [...byKey.values()];
}

/** Computes implied API dollar values ($/100%) for every observed 5-hour and weekly credential window. */
export function estimateQuotaWindows(db: Db, context: QuotaContext, plans?: {
  remote: ReadonlyMap<string, SpendEvent[]>;
  oldestDay: string;
}): QuotaWindowSummary[] {
  const basis = plans ? 'matched' : 'adjusted';
  if (!context.samples.length || !context.credentials.length) return [];
  const retained = oldestRetainedDay(db);
  const oldestDay = plans?.oldestDay ?? retained;
  if (oldestDay === null) return [];

  const sortedSamples: DatedSample[] = context.samples
    .map((sample) => { const atMs = Date.parse(sample.at); return { atMs, day: Number.isFinite(atMs) ? localDay(atMs) : '', sample }; })
    .filter((s) => Number.isFinite(s.atMs))
    .sort((a, b) => a.atMs - b.atMs);
  if (sortedSamples.length < 2) return [];

  let fromMs = sortedSamples[0]!.atMs, toMs = sortedSamples.at(-1)!.atMs;
  for (const { sample } of sortedSamples) {
    if (!sample.observed) continue;
    for (const windows of Object.values(sample.observed)) {
      for (const obs of Object.values(windows)) {
        if (!Number.isFinite(obs)) continue;
        if (obs < fromMs) fromMs = obs;
        if (obs > toMs) toMs = obs;
      }
    }
  }
  if (fromMs >= toMs) return [];

  const authIndices = new Set(context.credentials.map((c) => c.authIndex));
  const localFrom = plans && retained && localDay(fromMs) < retained ? Date.parse(`${retained}T00:00:00`) : fromMs;
  const spendByAuth = retained === null ? new Map<string, AccountSpend>() : loadSpendByAuth(db, localFrom, toMs, authIndices);
  // Retained spend lists back cached window indexes. Only sort fresh arrays.
  for (const [auth, remote] of plans?.remote ?? []) {
    const local = spendByAuth.get(auth);
    const events = [...(local?.events ?? []).filter((e) => e.atMs >= localFrom), ...remote].sort((a, b) => a.atMs - b.atMs);
    spendByAuth.set(auth, { events, fromMs, toMs });
  }
  const results: QuotaWindowSummary[] = [];

  for (const cred of context.credentials) {
    const account = spendByAuth.get(cred.authIndex);
    if (!account) continue;
    const windows = windowsForCredential(cred, sortedSamples);
    const hasFableWindow = cred.provider === 'claude' && windows.some((w) => w.key === FABLE_WEEKLY_KEY);
    const push = (windowKey: string, bucket: 'fiveHour' | 'weekly', scoped: boolean, estimate: QuotaWindowEstimate | null) => {
      if (estimate) results.push({ credentialId: cred.id, authIndex: cred.authIndex, provider: cred.provider, planLabel: cred.planLabel, windowKey, bucket, scoped, estimate });
    };
    for (const w of windows) {
      const bucket = windowBucket(cred.provider, w);
      if (!bucket) continue;
      if (cred.provider === 'claude' && w.key === 'seven_day' && hasFableWindow) {
        const isolated = estimateClaudeSevenDayNonFable(sortedSamples, cred, account, oldestDay, basis);
        push(w.key, bucket, w.scoped, isolated ?? estimateWindow(sortedSamples, cred, w.key, account, oldestDay, 'all', basis));
        continue;
      }
      if (cred.provider === 'claude' && w.key === 'five_hour' && hasFableWindow) {
        const nonFable = estimateWindow(sortedSamples, cred, w.key, account, oldestDay, 'non-fable-only', basis);
        push(w.key, bucket, w.scoped, nonFable ?? estimateWindow(sortedSamples, cred, w.key, account, oldestDay, 'all', basis));
        const fableOnly = estimateWindow(sortedSamples, cred, w.key, account, oldestDay, 'fable-only', basis);
        push(FABLE_FIVE_HOUR_KEY, 'fiveHour', true, fableOnly);
        continue;
      }
      push(w.key, bucket, w.scoped, estimateWindow(sortedSamples, cred, w.key, account, oldestDay, 'all', basis));
    }
  }
  return results;
}
