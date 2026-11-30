import { localDay } from '@shared/activityCounts';
import { tokenCost } from '@shared/modelPrices';
import { isFableModel, windowAppliesToModel } from '@shared/quotaValue';
import type { Db } from './activityDb';

/** Allow one minute after a request finishes for quota telemetry to reflect its usage. */
const QUOTA_REPORTING_LAG_MS = 60_000;

export interface SpendEvent { atMs: number; settledAtMs: number; provider: string; model: string; costUsd: number | null }
export type SpendFilter = 'all' | 'non-fable-only' | 'fable-only';
interface RawRequestRow {
  at: string | null; authIndex: string | null; provider: string | null; model: string | null;
  latencyMs: number | null;
  costUsd: number | null; inputTokens: number | null; outputTokens: number | null;
  cachedTokens: number | null; cacheWriteTokens: number | null; cacheWrite1hTokens: number | null;
  cacheWriteLongTokens: number | null; tier: string | null;
}

/** First index with `events[i].atMs > targetMs` (upper bound). */
function firstAfter(events: readonly SpendEvent[], targetMs: number): number {
  let lo = 0, hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid]!.atMs <= targetMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Oldest local day held in `requests`, or null when empty. Pruning drops whole days, so every day >= this is unpruned. */
export function oldestRetainedDay(db: Db): string | null {
  return (db.prepare('SELECT min(day) AS day FROM requests').get() as { day: string | null }).day;
}

/** Loads retained request costs in `[fromMs, toMs]` indexed by `authIndex` and sorted by timestamp. */
export function loadSpendByAuth(db: Db, fromMs: number, toMs: number, authIndices: ReadonlySet<string>): Map<string, SpendEvent[]> {
  const byAuth = new Map<string, SpendEvent[]>();
  if (authIndices.size === 0 || fromMs > toMs) return byAuth;
  const sql = `SELECT json_extract(event, '$.at') AS at, json_extract(event, '$.authIndex') AS authIndex,
    json_extract(event, '$.provider') AS provider, coalesce(json_extract(event, '$.effectiveModel'), json_extract(event, '$.model')) AS model,
    json_extract(event, '$.latencyMs') AS latencyMs,
    json_extract(event, '$.costUsd') AS costUsd, json_extract(event, '$.inputTokens') AS inputTokens,
    json_extract(event, '$.outputTokens') AS outputTokens, json_extract(event, '$.cachedTokens') AS cachedTokens,
    json_extract(event, '$.cacheWriteTokens') AS cacheWriteTokens, json_extract(event, '$.cacheWrite1hTokens') AS cacheWrite1hTokens,
    json_extract(event, '$.cacheWriteLongTokens') AS cacheWriteLongTokens, json_extract(event, '$.tier') AS tier
    FROM requests WHERE day >= ? AND day <= ?`;
  const rows = db.prepare(sql).all(localDay(fromMs), localDay(toMs)) as RawRequestRow[];
  for (const r of rows) {
    if (!r.authIndex || !authIndices.has(r.authIndex) || !r.at || !r.provider || !r.model) continue;
    const atMs = Date.parse(r.at);
    if (!Number.isFinite(atMs) || atMs < fromMs || atMs > toMs) continue;
    const tier = r.tier === 'fast' || r.tier === 'flex' || r.tier === 'standard' ? r.tier : null;
    const costUsd = typeof r.costUsd === 'number' && Number.isFinite(r.costUsd)
      ? r.costUsd
      : tokenCost(r.provider, r.model, r.at, {
          inputTokens: r.inputTokens ?? 0, outputTokens: r.outputTokens ?? 0, cachedTokens: r.cachedTokens ?? 0,
          cacheWriteTokens: r.cacheWriteTokens ?? 0, cacheWrite1hTokens: r.cacheWrite1hTokens, cacheWriteLongTokens: r.cacheWriteLongTokens, tier,
        })?.usd ?? null;
    let list = byAuth.get(r.authIndex);
    if (!list) { list = []; byAuth.set(r.authIndex, list); }
    const durationMs = Number.isFinite(r.latencyMs) && r.latencyMs! > 0 ? r.latencyMs! : 0;
    list.push({ atMs, settledAtMs: atMs + durationMs + QUOTA_REPORTING_LAG_MS, provider: r.provider, model: r.model, costUsd });
  }
  for (const list of byAuth.values()) list.sort((a, b) => a.atMs - b.atMs);
  return byAuth;
}

/** Sums matching API spend in `(fromMs, toMs]`; splits Fable vs non-Fable when requested. */
export function intervalSpend(
  events: readonly SpendEvent[],
  provider: string,
  windowKey: string,
  fromMs: number,
  toMs: number,
): { usd: number; fableUsd: number; nonFableUsd: number; unpriced: boolean } {
  let usd = 0, fableUsd = 0, nonFableUsd = 0;
  let unpriced = false;
  for (let i = firstAfter(events, fromMs); i < events.length && events[i]!.atMs <= toMs; i++) {
    const e = events[i]!;
    if (e.provider !== provider || !windowAppliesToModel(provider, windowKey, e.model)) continue;
    if (e.costUsd === null) { unpriced = true; continue; }
    usd += e.costUsd;
    if (provider === 'claude' && isFableModel(e.model)) fableUsd += e.costUsd;
    else nonFableUsd += e.costUsd;
  }
  return { usd, fableUsd, nonFableUsd, unpriced };
}

export function matchedSpend(spend: ReturnType<typeof intervalSpend>, filter: SpendFilter): number | null {
  if (spend.unpriced) return null;
  if (filter === 'non-fable-only') return spend.fableUsd > 0 ? null : spend.nonFableUsd;
  if (filter === 'fable-only') return spend.nonFableUsd > 0 ? null : spend.fableUsd;
  return spend.usd;
}

/** Tracks local spend that may still be missing from a reading. Readings arrive in time order. */
export function pendingSpend(events: readonly SpendEvent[], provider: string, key: string, filter: SpendFilter) {
  const starts = events.filter((e): e is SpendEvent & { costUsd: number } => {
    if (e.costUsd === null || e.costUsd <= 0 || e.provider !== provider || !windowAppliesToModel(provider, key, e.model)) return false;
    const fable = provider === 'claude' && isFableModel(e.model);
    return filter === 'all' || (filter === 'fable-only' ? fable : !fable);
  });
  const settlements = [...starts].sort((a, b) => a.settledAtMs - b.settledAtMs);
  let start = 0, settlement = 0, pending = 0;
  return (atMs: number) => {
    while (start < starts.length && starts[start]!.atMs <= atMs) pending += starts[start++]!.costUsd;
    while (settlement < settlements.length && settlements[settlement]!.settledAtMs <= atMs) pending -= settlements[settlement++]!.costUsd;
    return Math.max(0, pending);
  };
}
