import { isDeepStrictEqual } from 'node:util';
import { addCounts, addEvent, DETAIL_KEYS, emptyCounts, localDay, localHourStart, scaleDetailCosts, type DecodeCounts } from '@shared/activityCounts';
import { readTotalRows, storedTotalKey, type ActivityTotal } from './activityTotals';
import type { ActivityCounts, ActivityEvent } from '@shared/types';
import type { Db } from './activityDb';
import { fallbackKey, sameUsage } from './usageMerge';
import { connectionStatements } from './connectionStatements';
import { mergeHasThinking, mergeOutcome, resolvesPlaceholder } from './usageMetadataMerge';

const statementsFor = connectionStatements({
  insert: 'INSERT OR IGNORE INTO usage_identities (key, event, row_id, fallback_key, upstream_id, source, at, provider, client) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  boundary: "INSERT INTO meta (key, value) VALUES ('first-matchable-proxy', ?) ON CONFLICT(key) DO UPDATE SET value = min(value, excluded.value)",
  identity: 'SELECT * FROM usage_identities WHERE key = ?',
  removeIdentity: 'DELETE FROM usage_identities WHERE key = ?',
  removeRequest: "DELETE FROM requests WHERE id = ? AND json_extract(event, '$.source') = 'client-log' AND json_extract(event, '$.requestId') = ?",
  upstream: 'SELECT * FROM usage_identities WHERE upstream_id = ? AND source = ? AND matched = 0',
  session: 'SELECT * FROM usage_identities WHERE fallback_key = ? AND source = ? AND matched = 0',
  matched: 'UPDATE usage_identities SET matched = 1 WHERE key = ?',
  updateIdentity: 'UPDATE usage_identities SET event = ? WHERE key = ?',
});

const metadataStatementsFor = connectionStatements({
  readRequest: 'SELECT event FROM requests WHERE id = ?',
  updateRequest: 'UPDATE requests SET event = ? WHERE id = ?',
});

export interface IdentityRow { key: string; event: string; row_id: number; matched: number; source: string; at: string; provider: string; client: string | null; upstream_id: string | null }
export function identityEvent(row: IdentityRow): ActivityEvent {
  return { ...JSON.parse(row.event), source: row.source, at: row.at, provider: row.provider, client: row.client, upstreamId: row.upstream_id };
}
export const identityKey = (e: Pick<ActivityEvent, 'source' | 'requestId' | 'authIndex' | 'at'>): string => e.source === 'client-log' ? `client-log:${e.requestId}` : `proxy:${e.requestId}:${e.authIndex ?? ''}:${e.at}`;
/** identityKey as SQL over the stored event in column `event`, so a query can join requests to their identities. */
export const identityKeySql = (event: string): string => `CASE WHEN json_extract(${event}, '$.source') = 'client-log' THEN 'client-log:' || json_extract(${event}, '$.requestId')
  ELSE 'proxy:' || json_extract(${event}, '$.requestId') || ':' || coalesce(json_extract(${event}, '$.authIndex'), '') || ':' || json_extract(${event}, '$.at') END`;

export type AccountedActivityEvent = ActivityEvent & Partial<DecodeCounts & Pick<ActivityCounts, 'costUsd' | 'uncachedCostUsd'
  | 'latencyCount' | 'latencySumMs' | 'ttftCount' | 'ttftSumMs'>>;
/** Uses the cost actually counted when available, including migration's historical price scaling. */
export function accountedUsage(e: AccountedActivityEvent): ActivityCounts {
  const counts = emptyCounts();
  addEvent(counts, e);
  if (e.costUsd !== undefined) scaleDetailCosts(counts, e.costUsd);
  counts.costUsd = e.costUsd ?? counts.costUsd;
  counts.uncachedCostUsd = e.uncachedCostUsd ?? counts.uncachedCostUsd;
  return counts;
}

/** What an identity's request added to its total. Identities recorded before the detail fields (#155) added none of them. */
export function countedUsage(row: IdentityRow): ActivityCounts {
  const counts = accountedUsage(identityEvent(row));
  if ((JSON.parse(row.event) as { detail?: boolean }).detail !== true) for (const k of DETAIL_KEYS) counts[k] = 0;
  return counts;
}

/** Only accounting and match fields survive retention, including mergeable timing counts/sums. `detail` marks usage counted with the detail fields. */
export function rememberUsage(db: Db, e: AccountedActivityEvent, id: number, totalStart: number | null = localHourStart(Date.parse(e.at)), totalDay = localDay(Date.parse(e.at))): void {
  const { requestId, model, authIndex, sessionId, turnKey, thinkingTokens,
    inputTokens, outputTokens, cachedTokens, cacheWriteTokens, cacheWrite1hTokens, cacheWriteLongTokens, tier, failed } = e;
  const { costUsd, uncachedCostUsd, latencyCount, latencySumMs, ttftCount, ttftSumMs, decodeCount, decodeMs, decodeTokens,
    measuredDecodeCount, measuredDecodeMs, measuredDecodeTokens } = accountedUsage(e);
  const statements = statementsFor(db);
  statements.insert.run([identityKey(e), JSON.stringify({
    costUsd, uncachedCostUsd, latencyCount, latencySumMs, ttftCount, ttftSumMs, decodeCount, decodeMs, decodeTokens,
    measuredDecodeCount, measuredDecodeMs, measuredDecodeTokens,
    ...(e.effectiveModel ? { effectiveModel: e.effectiveModel } : {}), ...(e.reasoningEffort ? { reasoningEffort: e.reasoningEffort } : {}),
    totalStart, totalDay, requestId, model, authIndex, sessionId, turnKey, thinkingTokens, detail: true,
    inputTokens, outputTokens, cachedTokens, cacheWriteTokens, cacheWrite1hTokens, cacheWriteLongTokens, tier, failed,
  }), id, fallbackKey(e), e.upstreamId, e.source, e.at, e.provider, e.client]);
  if (e.source === 'proxy' && (e.upstreamId || e.sessionId)) {
    statements.boundary.run(e.at);
  }
}

/** Retention can recycle row IDs; only the identity or its matched partner owns the stored event. */
function ownedRequest(db: Db, identity: IdentityRow): ActivityEvent | undefined {
  const row = metadataStatementsFor(db).readRequest.get(identity.row_id) as { event: string } | undefined;
  if (!row) return undefined;
  const event = JSON.parse(row.event) as ActivityEvent;
  const key = identityKey(event);
  if (key === identity.key) return event;
  const partner = statementsFor(db).identity.get(key) as IdentityRow | undefined;
  if (identity.matched && partner?.matched && partner.source !== identity.source
    && partner.row_id === identity.row_id && sameUsage(identityEvent(identity), identityEvent(partner))) return event;
  return undefined;
}

function fillMetadata(db: Db, identity: IdentityRow, primary: ActivityEvent, secondary: ActivityEvent): void {
  const old = ownedRequest(db, identity);
  if (!old) return;
  const parentSessionId = primary.parentSessionId ?? secondary.parentSessionId ?? null;
  const sessionKind = !primary.parentSessionId && secondary.parentSessionId && secondary.sessionKind
    ? secondary.sessionKind
    : primary.sessionKind ?? secondary.sessionKind ?? null;
  const sessionId = primary.sessionId && primary.sessionId === parentSessionId && secondary.sessionId && secondary.sessionId !== parentSessionId
    ? secondary.sessionId
    : primary.sessionId ?? secondary.sessionId ?? null;
  const hasThinking = mergeHasThinking(primary.hasThinking, secondary.hasThinking);
  const outcome = mergeOutcome(primary, secondary);
  // Timing belongs to the counted row; a client log's measured timing fills only another client-log row.
  const bothLocal = primary.source === 'client-log' && secondary.source === 'client-log';
  // Only client logs record it; a re-read log's project replaces the folder an older version stored.
  const workspace = secondary.workspace ?? primary.workspace ?? null;
  const fields = {
    ...(bothLocal ? { latencyMs: primary.latencyMs ?? secondary.latencyMs ?? null, ttftMs: primary.ttftMs ?? secondary.ttftMs ?? null } : {}),
    ...(bothLocal && resolvesPlaceholder(primary, secondary) ? { model: secondary.model } : {}),
    ...(workspace !== null || old.workspace !== undefined ? { workspace } : {}),
    turnKey: primary.turnKey ?? secondary.turnKey ?? null,
    thinkingTokens: primary.thinkingTokens ?? secondary.thinkingTokens ?? null,
    ...(hasThinking !== null || old.hasThinking !== undefined ? { hasThinking } : {}),
    clientVersion: primary.clientVersion ?? secondary.clientVersion ?? null,
    settingsHash: primary.settingsHash ?? secondary.settingsHash ?? null,
    reasoningEffort: primary.reasoningEffort ?? secondary.reasoningEffort ?? null,
    parentSessionId,
    sessionKind,
    sessionId,
    ...(outcome ? { outcome } : {}),
  };
  if (Object.entries(fields).some(([key, value]) => key === 'outcome'
    ? !isDeepStrictEqual(old.outcome, value)
    : (old[key as keyof typeof fields] ?? null) !== value)) {
    metadataStatementsFor(db).updateRequest.run(JSON.stringify({ ...old, ...fields }), identity.row_id);
  }
  Object.assign(primary, fields);
}

export interface UsageMerge {
  skip: boolean;
  removeCounts?: ActivityCounts;
  removeKey?: string;
  /** Counts the identity adds back after an in-place fill; `addTotal` seeds its bucket when none is loaded. */
  addCounts?: ActivityCounts;
  addTotal?: Omit<ActivityTotal, keyof ActivityCounts>;
  relinkKey?: string;
  id?: number;
}

/**
 * Fills what a re-read client log adds to an unmatched identity (thinking, a resolved Antigravity model) by UPDATE.
 * Returns the counts to move; the caller owns the totals.
 */
function fillAccounting(db: Db, existing: IdentityRow, e: ActivityEvent): Pick<UsageMerge, 'removeCounts' | 'removeKey' | 'addCounts' | 'addTotal'> | undefined {
  const parsed = JSON.parse(existing.event) as Record<string, unknown>;
  const old = identityEvent(existing);
  const patch: Record<string, unknown> = {};
  if (typeof parsed.thinkingTokens !== 'number' && typeof e.thinkingTokens === 'number') patch.thinkingTokens = e.thinkingTokens;
  const model = resolvesPlaceholder(old, e);
  if (model) Object.assign(patch, { model: e.model, ...(e.reasoningEffort ? { reasoningEffort: e.reasoningEffort } : {}) });
  if (!Object.keys(patch).length) return undefined;
  const next: Record<string, unknown> = { ...parsed, ...patch };
  if (model) {
    // The placeholder had no price; the named model is priced as a new request would be.
    delete next.costUsd; delete next.uncachedCostUsd;
    const priced = accountedUsage(identityEvent({ ...existing, event: JSON.stringify(next) }));
    Object.assign(next, { costUsd: priced.costUsd, uncachedCostUsd: priced.uncachedCostUsd });
  }
  const nextRow: IdentityRow = { ...existing, event: JSON.stringify(next) };
  statementsFor(db).updateIdentity.run(nextRow.event, existing.key);
  return { removeCounts: countedUsage(existing), removeKey: removalKey(existing), addCounts: countedUsage(nextRow), addTotal: totalBase(nextRow) };
}

/** The unmatched record of the same request from the other source. */
function findMatch(db: Db, e: ActivityEvent): IdentityRow | undefined {
  const statements = statementsFor(db);
  const opposite = e.source === 'proxy' ? 'client-log' : 'proxy';
  const matches = (row: IdentityRow) => sameUsage(identityEvent(row), e);
  const upstream = e.upstreamId ? (statements.upstream.all(e.upstreamId, opposite) as IdentityRow[]).find(matches) : undefined;
  return upstream ?? (e.sessionId ? (statements.session.all(fallbackKey(e), opposite) as IdentityRow[]).find(matches) : undefined);
}

/** Neither recorded already nor matching a record from the other source. */
export const isNewUsage = (db: Db, e: ActivityEvent): boolean => !statementsFor(db).identity.get(identityKey(e)) && !findMatch(db, e);

/** Called inside the same transaction as totals, requests and checkpoints. */
export function reconcileUsage(db: Db, e: ActivityEvent): UsageMerge {
  const statements = statementsFor(db);
  const existing = statements.identity.get(identityKey(e)) as IdentityRow | undefined;
  if (existing) {
    const old = identityEvent(existing);
    const retained = ownedRequest(db, existing);
    // Streaming blocks can precede final usage; copied earlier blocks must never undo the final count.
    if (e.source === 'client-log' && !existing.matched && ((!old.upstreamId && e.upstreamId) || e.outputTokens > old.outputTokens)) {
      statements.removeIdentity.run(identityKey(e));
      statements.removeRequest.run(existing.row_id, old.requestId);
      e.upstreamId = e.upstreamId ?? old.upstreamId;
      const hasThinking = mergeHasThinking(e.hasThinking, retained?.hasThinking ?? old.hasThinking);
      if (hasThinking !== null) e.hasThinking = hasThinking;
      const outcome = mergeOutcome(retained, e);
      if (outcome) e.outcome = outcome;
      return { ...reconcileUsage(db, e), removeCounts: countedUsage(existing), removeKey: removalKey(existing) };
    }
    if (retained) fillMetadata(db, existing, retained, e);
    const filled = e.source === 'client-log' && !existing.matched ? fillAccounting(db, existing, e) : undefined;
    return { skip: true, id: existing.row_id, ...filled };
  }
  const match = findMatch(db, e);
  if (!match) return { skip: false };
  statements.matched.run(match.key);
  const other = ownedRequest(db, match) ?? identityEvent(match);
  if (e.source === 'proxy') fillMetadata(db, match, e, other);
  rememberUsage(db, e, e.source === 'proxy' ? 0 : match.row_id);
  statements.matched.run(identityKey(e));
  if (e.source === 'client-log') { fillMetadata(db, match, other, e); return { skip: true, id: match.row_id }; }
  statements.removeRequest.run(match.row_id, identityEvent(match).requestId);
  return { skip: false, removeCounts: countedUsage(match), removeKey: removalKey(match), relinkKey: match.key };
}

/** The totals bucket an identity counts in: its recorded hour (or legacy day) and dimensions. */
export function totalBase(row: IdentityRow): Omit<ActivityTotal, keyof ActivityCounts> {
  const e = identityEvent(row) as ActivityEvent & { totalStart?: number | null; totalDay?: string };
  return {
    day: e.totalDay ?? localDay(Date.parse(e.at)), ...(e.totalStart == null ? {} : { start: e.totalStart }),
    provider: e.provider, authIndex: e.authIndex, model: e.model, client: e.client ?? null, source: e.source ?? 'proxy',
    ...(e.effectiveModel ? { effectiveModel: e.effectiveModel } : {}), ...(e.reasoningEffort ? { reasoningEffort: e.reasoningEffort } : {}),
  };
}

/** A legacy identity belongs to the daily baseline even if newer usage shares its hour. */
export function removalKey(row: IdentityRow, reasoningEffort?: string | null): string {
  const e = identityEvent(row) as ActivityEvent & { totalStart?: number | null; totalDay?: string };
  return storedTotalKey({ ...e, reasoningEffort: reasoningEffort ?? e.reasoningEffort,
    day: e.totalDay ?? localDay(Date.parse(e.at)), start: e.totalStart ?? undefined });
}

/** Repair deleted transcript links only when a retained matched proxy is unambiguous. */
export function repairMatchedIdentities(db: Db): void {
  const missing = (db.prepare("SELECT * FROM usage_identities WHERE source = 'client-log' AND matched = 1").all() as IdentityRow[])
    .filter((row) => !ownedRequest(db, row));
  const candidates = db.prepare(`SELECT * FROM usage_identities AS i WHERE source = 'proxy' AND matched = 1
    AND (upstream_id = ? OR fallback_key = ?) AND EXISTS (SELECT 1 FROM requests WHERE id = i.row_id)`);
  const link = db.prepare('UPDATE usage_identities SET row_id = ? WHERE key = ?');
  for (const row of missing) {
    const event = identityEvent(row);
    const matches = (candidates.all(event.upstreamId, fallbackKey(event)) as IdentityRow[]).filter((other) => ownedRequest(db, other) && sameUsage(identityEvent(other), event));
    if (matches.length === 1) link.run(matches[0]!.row_id, row.key);
  }
}

/** Updates `usage_identities` metadata in place and moves accounted counts between `activity_totals` buckets. */
export function relabelIdentities(
  db: Db,
  rows: IdentityRow[],
  patchFor: (row: IdentityRow, parsed: Record<string, unknown>) => Record<string, unknown> | null,
  reprice = false,
): boolean {
  const byStoredKey = new Map<string, { dbKey: string; total: ActivityTotal }>();
  for (const r of readTotalRows(db)) byStoredKey.set(storedTotalKey(r.total), { dbKey: r.key, total: r.total });
  const dirty = new Set<string>();
  const updateId = db.prepare('UPDATE usage_identities SET event = ? WHERE key = ?');
  let changed = false;
  for (const row of rows) {
    const parsed = JSON.parse(row.event) as Record<string, unknown>;
    const patch = patchFor(row, parsed);
    if (!patch) continue;
    changed = true;
    const oldCounts = countedUsage(row);
    const nextParsed: Record<string, unknown> = { ...parsed, ...patch };
    if (reprice) {
      delete nextParsed.costUsd;
      delete nextParsed.uncachedCostUsd;
      const repriced = accountedUsage(identityEvent({ ...row, event: JSON.stringify(nextParsed) }));
      nextParsed.costUsd = repriced.costUsd;
      nextParsed.uncachedCostUsd = repriced.uncachedCostUsd;
    }
    const nextJson = JSON.stringify(nextParsed);
    updateId.run(nextJson, row.key);
    // Matched client-log rows are not counted in activity_totals; their proxy twin is.
    if (row.source === 'client-log' && row.matched === 1) continue;
    const nextRow: IdentityRow = { ...row, event: nextJson };
    const nextCounts = reprice ? countedUsage(nextRow) : oldCounts;
    const oldKey = removalKey(row);
    const newBase = totalBase(nextRow);
    const newKey = storedTotalKey(newBase);
    if (oldKey === newKey && !reprice) continue;
    const oldEntry = byStoredKey.get(oldKey);
    if (oldEntry) {
      for (const k of Object.keys(oldCounts) as (keyof ActivityCounts)[]) oldEntry.total[k] -= oldCounts[k];
      dirty.add(oldKey);
    }
    let newEntry = byStoredKey.get(newKey);
    if (!newEntry) {
      newEntry = { dbKey: newKey, total: { ...newBase, ...emptyCounts() } };
      byStoredKey.set(newKey, newEntry);
    }
    addCounts(newEntry.total, nextCounts);
    dirty.add(newKey);
  }
  if (!changed) return false;
  const save = db.prepare('INSERT OR REPLACE INTO activity_totals (key, total) VALUES (?, ?)');
  const del = db.prepare('DELETE FROM activity_totals WHERE key = ?');
  for (const key of dirty) {
    const entry = byStoredKey.get(key)!;
    if (entry.total.requests <= 0) del.run(entry.dbKey);
    else save.run(entry.dbKey, JSON.stringify(entry.total));
  }
  return true;
}
