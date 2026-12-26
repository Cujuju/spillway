import { windowBucket, type QuotaWindowEstimate, type QuotaWindowSummary } from '@shared/quotaValue';
import type { HistorySample } from '@shared/types';
import type { Db } from './activityDb';
import type { AccountSpend, SpendEvent } from './quotaSpend';
import { loadSpendByAuth } from './retainedSpend';
import type { RequestWindow } from './retainedTurns';
import { isQuotaSnapshot } from './quotaSamples';
import { oldestRetainedDay } from './requestPrune';
import { estimateClaudeSevenDayNonFable, estimateWindow, FABLE_WEEKLY_KEY, type DatedSample } from './quotaWindowEstimate';

export { planReachForCombo } from '@shared/quotaValue';

const FABLE_FIVE_HOUR_KEY = 'five_hour_fable';

interface WindowEstimates {
  key: string;
  accounts: Map<string, AccountSpend>;
  results: QuotaWindowSummary[];
}
// Keep just the last local estimate for each calculation on the worker's current history snapshot.
const estimates = new WeakMap<HistorySample[], Partial<Record<'matched' | 'adjusted', WindowEstimates>>>();

function sameSpend(previous: Map<string, AccountSpend>, current: Map<string, AccountSpend>): boolean {
  if (previous.size !== current.size) return false;
  for (const [auth, account] of current) {
    const last = previous.get(auth);
    if (last?.events !== account.events || last.fromMs !== account.fromMs || last.toMs !== account.toMs) return false;
  }
  return true;
}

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
  fromMs?: number;
}, window?: RequestWindow): QuotaWindowSummary[] {
  const basis = plans ? 'matched' : 'adjusted';
  if (!context.samples.length || !context.credentials.length) return [];
  const retained = oldestRetainedDay(db);
  const localStart = retained === null ? null : Date.parse(`${retained}T00:00:00`);
  const coverageStart = plans?.fromMs ?? localStart;
  if (coverageStart === null) return [];

  const sortedSamples: DatedSample[] = context.samples
    .map((sample) => ({ atMs: Date.parse(sample.at), sample }))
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
  fromMs = Math.max(fromMs, coverageStart);
  if (fromMs >= toMs) return [];

  const authIndices = new Set(context.credentials.map((c) => c.authIndex));
  const localFrom = Math.max(fromMs, localStart ?? fromMs);
  const spendByAuth = retained === null ? new Map<string, AccountSpend>() : loadSpendByAuth(db, localFrom, toMs, authIndices, window);
  // RetainedSpend replaces its event lists after a write, import or price change. Merged history has separate inputs.
  const cacheable = isQuotaSnapshot(context.samples) && plans?.fromMs === undefined && !plans?.remote.size;
  const key = cacheable ? JSON.stringify(context.credentials) : '';
  const cached = cacheable && estimates.get(context.samples)?.[basis];
  if (cached && cached.key === key && sameSpend(cached.accounts, spendByAuth)) return structuredClone(cached.results);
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
        const isolated = estimateClaudeSevenDayNonFable(sortedSamples, cred, account, basis);
        push(w.key, bucket, w.scoped, isolated ?? estimateWindow(sortedSamples, cred, w.key, account, 'all', basis));
        continue;
      }
      if (cred.provider === 'claude' && w.key === 'five_hour' && hasFableWindow) {
        const nonFable = estimateWindow(sortedSamples, cred, w.key, account, 'non-fable-only', basis);
        push(w.key, bucket, w.scoped, nonFable ?? estimateWindow(sortedSamples, cred, w.key, account, 'all', basis));
        const fableOnly = estimateWindow(sortedSamples, cred, w.key, account, 'fable-only', basis);
        push(FABLE_FIVE_HOUR_KEY, 'fiveHour', true, fableOnly);
        continue;
      }
      push(w.key, bucket, w.scoped, estimateWindow(sortedSamples, cred, w.key, account, 'all', basis));
    }
  }
  if (cacheable) {
    const held = estimates.get(context.samples) ?? {};
    held[basis] = { key, accounts: spendByAuth, results: structuredClone(results) };
    estimates.set(context.samples, held);
  }
  return results;
}
