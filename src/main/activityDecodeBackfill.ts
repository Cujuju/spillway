import { addDecodeSample, emptyDecodeCounts } from '@shared/activityCounts';
import { decodeSample, type DecodeSample } from '@shared/decodeSpeed';
import type { ActivityEvent } from '@shared/types';
import type { Db } from './activityDb';
import { readTotalRows, storedTotalKey, type ActivityTotal } from './activityTotals';
import { countedUsage, identityEvent, identityKey, removalKey, type IdentityRow } from './usageLedger';
import { sameUsage as sameMatchedUsage } from './usageMerge';
import { addResidual, RESIDUAL_COUNTS, type CandidateBucket, type DecodeBackfillRow, type PendingOwner, type ResidualCounts } from './activityDecodeAllocations';
import { solveGroup } from './activityDecodeSolver';

/** Padding around uncertain rows' timestamps to cover timezone and pinned-day offsets when loading peer identities. */
const RESIDUAL_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;
type MatchedClientRow = IdentityRow & { client_rowid: number };

function matchedClientPartner(clients: MatchedClientRow[], row: Omit<DecodeBackfillRow, 'request_event'>, proxyEvent: ActivityEvent): MatchedClientRow | null {
  const exact = row.upstream_id ? clients.filter((c) => c.upstream_id === row.upstream_id && c.provider === row.provider) : [];
  const matches = exact.length ? exact : clients.filter((c) => sameMatchedUsage(identityEvent(c), proxyEvent));
  return matches.length === 1 ? matches[0]! : null;
}

/** Proves each uncertain merged proxy identity's owning effort bucket by subtracting known identities from recorded totals. */
function resolveUncertainOwners(
  db: Db,
  totals: Map<string, { key: string; total: ActivityTotal }>,
  uncertain: { row: DecodeBackfillRow; effort: string }[],
): Map<string, string | null | undefined> {
  const baseKeys = new Set<string>();
  const candidateKeys = new Set<string>();
  let minMs = Infinity;
  let maxMs = -Infinity;
  for (const { row, effort } of uncertain) {
    const baseKey = removalKey(row);
    baseKeys.add(baseKey);
    candidateKeys.add(baseKey);
    candidateKeys.add(removalKey(row, effort));
    const t = Date.parse(row.at);
    if (Number.isFinite(t)) { minMs = Math.min(minMs, t); maxMs = Math.max(maxMs, t); }
  }
  const siblingsByBase = new Map<string, CandidateBucket[]>();
  for (const [key, { total }] of totals) {
    if (!total.reasoningEffort) continue;
    const baseKey = storedTotalKey({ ...total, reasoningEffort: undefined });
    const list = siblingsByBase.get(baseKey) ?? [];
    list.push({ key, effort: total.reasoningEffort });
    siblingsByBase.set(baseKey, list);
  }
  const fromAt = Number.isFinite(minMs) ? new Date(minMs - RESIDUAL_WINDOW_MS).toISOString().slice(0, 10) : '';
  const toAt = Number.isFinite(maxMs) ? `${new Date(maxMs + RESIDUAL_WINDOW_MS).toISOString().slice(0, 10)}T99` : '\uffff';
  const rawPeers = db.prepare(`SELECT i.key, i.event, i.row_id, i.matched, i.source, i.at, i.provider, i.client, i.upstream_id,
    i.rowid AS identity_rowid, json_extract(i.event, '$.reasoningEffort') AS identity_effort, r.event AS request_event
    FROM usage_identities AS i LEFT JOIN requests AS r ON r.id = i.row_id
    WHERE i.source = 'proxy' AND i.at BETWEEN ? AND ?`).all(fromAt, toAt) as (Omit<DecodeBackfillRow, 'request_event'> & { request_event: string | null })[];
  const peers = rawPeers.map((peer) => {
    const baseKey = removalKey(peer);
    let ownedRequest = false;
    let reqEffort: string | null = null;
    if (peer.request_event) {
      const req = JSON.parse(peer.request_event) as ActivityEvent;
      req.source ??= 'proxy';
      if (identityKey(req) === peer.key) {
        ownedRequest = true;
        if (peer.matched === 1 && !peer.identity_effort && req.reasoningEffort) reqEffort = req.reasoningEffort;
      }
    }
    let options: CandidateBucket[] | null = null;
    let pruned = false;
    if (baseKeys.has(baseKey) && peer.matched === 1 && !peer.identity_effort) {
      if (reqEffort) {
        const effortKey = removalKey(peer, reqEffort);
        candidateKeys.add(effortKey);
        options = [{ key: baseKey, effort: null }, { key: effortKey, effort: reqEffort }];
      } else if (!ownedRequest) {
        const siblings = siblingsByBase.get(baseKey) ?? [];
        if (siblings.length) {
          for (const s of siblings) candidateKeys.add(s.key);
          options = [{ key: baseKey, effort: null }, ...siblings];
          pruned = true;
        }
      }
    }
    return { peer, baseKey, options, pruned };
  });
  const residuals = new Map<string, ResidualCounts>();
  for (const k of candidateKeys) {
    const entry = totals.get(k);
    if (!entry) continue;
    const copy = {} as ResidualCounts;
    for (const f of RESIDUAL_COUNTS) copy[f] = entry.total[f];
    residuals.set(k, copy);
  }
  const groups = new Map<string, PendingOwner[]>();
  for (const { peer, baseKey, options, pruned } of peers) {
    if (options) {
      const list = groups.get(baseKey) ?? [];
      list.push({ row: peer, counts: countedUsage(peer), baseKey, options, pruned });
      groups.set(baseKey, list);
    } else if (candidateKeys.has(baseKey)) {
      const res = residuals.get(baseKey);
      if (res) addResidual(res, countedUsage(peer), -1);
    }
  }
  const matchedClients = db.prepare(`SELECT rowid AS client_rowid, key, event, row_id, matched, source, at, provider, client, upstream_id
    FROM usage_identities WHERE row_id = ? AND source = 'client-log' AND matched = 1`);
  const hintCache = new Map<string, readonly (string | null)[]>();
  const hintEffortsFor = (item: PendingOwner): readonly (string | null)[] => {
    const cached = hintCache.get(item.row.key);
    if (cached) return cached;
    const partner = matchedClientPartner(matchedClients.all(item.row.row_id) as MatchedClientRow[], item.row, identityEvent(item.row));
    const clientFirst = !!partner && partner.client_rowid < item.row.identity_rowid;
    const ledger = clientFirst ? identityEvent(partner).reasoningEffort || null : null;
    const retained = clientFirst ? ledger ?? (item.options.length === 2 ? item.options[1]!.effort : null) : null;
    const hints = [ledger, retained] as const;
    hintCache.set(item.row.key, hints);
    return hints;
  };
  const resolved = new Map<string, string | null | undefined>();
  for (const items of groups.values()) {
    for (const [k, v] of solveGroup(items, residuals, hintEffortsFor)) resolved.set(k, v);
  }
  return resolved;
}

/** Backfills decode samples into their owning totals and identities. Caller owns the transaction. */
export function backfillRetainedDecodeTotals(db: Db): void {
  const retained = db.prepare(`SELECT i.key, i.event, i.row_id, i.matched, i.source, i.at, i.provider, i.client, i.upstream_id,
    i.rowid AS identity_rowid, json_extract(i.event, '$.reasoningEffort') AS identity_effort,
    r.event AS request_event FROM usage_identities AS i JOIN requests AS r ON r.id = i.row_id
    WHERE i.source = 'proxy' AND json_extract(i.event, '$.decodeCount') IS NULL
    AND r.failed = 0 AND json_type(r.event, '$.stream') = 'true'`).all() as DecodeBackfillRow[];
  if (!retained.length) return;
  const totals = new Map(readTotalRows(db).map((row) => [storedTotalKey(row.total), row]));
  const eligible: { row: DecodeBackfillRow; sample: DecodeSample; uncertainEffort: string | null }[] = [];
  const uncertain: { row: DecodeBackfillRow; effort: string }[] = [];
  for (const row of retained) {
    const request = JSON.parse(row.request_event) as ActivityEvent;
    request.source ??= 'proxy';
    if (identityKey(request) !== row.key) continue;
    const sample = decodeSample(request);
    if (!sample) continue;
    const uncertainEffort = row.matched === 1 && !row.identity_effort && request.reasoningEffort ? request.reasoningEffort : null;
    eligible.push({ row, sample, uncertainEffort });
    if (uncertainEffort) uncertain.push({ row, effort: uncertainEffort });
  }
  const resolved = uncertain.length ? resolveUncertainOwners(db, totals, uncertain) : null;
  const dirty = new Map<string, ActivityTotal>();
  const updateIdentity = db.prepare(`UPDATE usage_identities SET event = json_patch(
    CASE WHEN @effort IS NULL THEN event ELSE json_set(event, '$.reasoningEffort', @effort) END,
    @counts) WHERE key = @key`);
  for (const { row, sample, uncertainEffort } of eligible) {
    let effort: string | null = null;
    if (uncertainEffort) {
      const decided = resolved!.get(row.key);
      if (decided === undefined) continue;
      effort = decided;
    }
    const entry = totals.get(removalKey(row, effort));
    if (!entry) continue;
    const { key: dbKey, total } = entry;
    const counts = emptyDecodeCounts();
    addDecodeSample(counts, sample);
    addDecodeSample(total, sample);
    dirty.set(dbKey, total);
    updateIdentity.run({ counts: JSON.stringify(counts), effort, key: row.key });
  }
  const updateTotal = db.prepare('UPDATE activity_totals SET total = ? WHERE key = ?');
  for (const [dbKey, total] of dirty) updateTotal.run(JSON.stringify(total), dbKey);
}
