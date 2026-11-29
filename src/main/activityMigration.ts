import { DETAIL_COST_KEYS, localDay, localHourStart } from '@shared/activityCounts';
import { decodeSample } from '@shared/decodeSpeed';
import type { ActivityCounts, ActivityEvent } from '@shared/types';
import type { Db } from './activityDb';
import { addToTotals, dailyTotals, readTotalRows, storedTotalKey, totalKey, type ActivityTotal } from './activityTotals';
import { accountedUsage, identityEvent, identityKey, rememberUsage, removalKey, type IdentityRow } from './usageLedger';
import { sameUsage as sameMatchedUsage } from './usageMerge';

/** Exact counts that prove a day's stored requests are the whole day. Cost is excluded: prices may have changed since. */
const USAGE_COUNTS = ['requests', 'failed', 'inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens', 'unpricedRequests'] as const;
/** Cost recorded at request time; the rebuild keeps it rather than repricing. */
const RECORDED_COSTS = ['costUsd', 'uncachedCostUsd'] as const;

const sameUsage = (a: ActivityCounts, b: ActivityCounts) => USAGE_COUNTS.every((k) => a[k] === b[k]);

interface DecodeBackfillRow extends IdentityRow {
  identity_rowid: number;
  identity_effort: string | null;
  request_event: string;
}

type MatchedClientRow = IdentityRow & { client_rowid: number };

/** Backfills decode samples into their owning totals and identities. Caller owns the transaction. */
export function backfillRetainedDecodeTotals(db: Db): void {
  const retained = db.prepare(`SELECT i.key, i.event, i.row_id, i.matched, i.source, i.at, i.provider, i.client, i.upstream_id,
    i.rowid AS identity_rowid, json_extract(i.event, '$.reasoningEffort') AS identity_effort,
    r.event AS request_event FROM usage_identities AS i JOIN requests AS r ON r.id = i.row_id
    WHERE i.source = 'proxy' AND json_extract(i.event, '$.decodeCount') IS NULL
    AND r.failed = 0 AND json_type(r.event, '$.stream') = 'true'`).all() as DecodeBackfillRow[];
  if (!retained.length) return;
  const totals = new Map(readTotalRows(db).map((row) => [storedTotalKey(row.total), row]));
  const dirty = new Map<string, ActivityTotal>();
  const matchedClients = db.prepare(`SELECT rowid AS client_rowid, key, event, row_id, matched, source, at, provider, client, upstream_id
    FROM usage_identities WHERE row_id = ? AND source = 'client-log' AND matched = 1`);
  const updateIdentity = db.prepare(`UPDATE usage_identities SET event = json_set(
    CASE WHEN @effort IS NULL THEN event ELSE json_set(event, '$.reasoningEffort', @effort) END,
    '$.decodeCount', 1, '$.decodeMs', @ms, '$.decodeTokens', @tokens) WHERE key = @key`);
  for (const row of retained) {
    const request = JSON.parse(row.request_event) as ActivityEvent;
    request.source ??= 'proxy';
    if (identityKey(request) !== row.key) continue;
    const sample = decodeSample(request);
    if (!sample) continue;
    // Only client-first matches could inherit effort before the proxy total was incremented.
    let effort: string | null = null;
    if (row.matched === 1 && !row.identity_effort && request.reasoningEffort) {
      const proxyEvent = identityEvent(row);
      const clients = matchedClients.all(row.row_id) as MatchedClientRow[];
      if (clients.some((c) => c.client_rowid < row.identity_rowid && sameMatchedUsage(identityEvent(c), proxyEvent))) {
        effort = request.reasoningEffort;
      }
    }
    const entry = totals.get(removalKey(row, effort));
    if (!entry) continue;
    const { key: dbKey, total } = entry;
    total.decodeCount++;
    total.decodeMs += sample.ms;
    total.decodeTokens += sample.tokens;
    dirty.set(dbKey, total);
    updateIdentity.run({ ...sample, effort, key: row.key });
  }
  const updateTotal = db.prepare('UPDATE activity_totals SET total = ? WHERE key = ?');
  for (const [dbKey, total] of dirty) updateTotal.run(JSON.stringify(total), dbKey);
}

/** Rebuilds each whole-day baseline as hourly totals when the day's stored requests account for all of it. Caller owns the transaction. */
export function rebuildRetainedTotals(db: Db): void {
  const stored = readTotalRows(db);
  const rawKeys = new Map(stored.map(({ key, total }) => [storedTotalKey(total), key]));
  const byDay = new Map<string, ActivityTotal[]>();
  for (const { total: t } of stored) {
    const rows = byDay.get(t.day) ?? [];
    rows.push(t);
    byDay.set(t.day, rows);
  }
  // Finish the single day-index scan before writing; SQLite forbids writes while its iterator is active.
  const candidates = new Set([...byDay].filter(([, rows]) => rows.some((t) => t.start === undefined)).map(([day]) => day));
  if (!candidates.size) return;
  let day = '';
  let events: RetainedRequest[] = [];
  for (const row of db.prepare('SELECT day, id, event FROM requests ORDER BY day').all() as { day: string; id: number; event: string }[]) {
    if (row.day !== day) {
      rebuildDay(db, day, byDay.get(day) ?? [], events, rawKeys);
      day = row.day;
      events = [];
    }
    if (candidates.has(day)) {
      const e = JSON.parse(row.event) as ActivityEvent;
      events.push({ id: row.id, event: { ...e, client: e.client ?? null, source: e.source ?? 'proxy', cacheWriteTokens: e.cacheWriteTokens ?? 0 } });
    }
  }
  rebuildDay(db, day, byDay.get(day) ?? [], events, rawKeys);
}

interface RetainedRequest { id: number; event: ActivityEvent }

function rebuildDay(db: Db, day: string, existing: ActivityTotal[], requests: RetainedRequest[], rawKeys: Map<string, string>): void {
  if (!existing.some((t) => t.start === undefined)) return;
  const pinBaseline = db.prepare("UPDATE usage_identities SET event = json_set(event, '$.totalDay', ?) WHERE key = ? AND json_extract(event, '$.totalStart') IS NULL");
  for (const { event: e } of requests) pinBaseline.run(day, identityKey(e));
  // Reject the entire day: ignoring misplaced requests cannot prove completeness.
  if (requests.some(({ event: e }) => localDay(Date.parse(e.at)) !== day)) return;
  const hours = new Map<string, ActivityTotal>();
  for (const { event: e } of requests) addToTotals(hours, e);
  const before = new Map(dailyTotals(existing).map((t) => [totalKey(t), t]));
  const after = dailyTotals(hours.values());
  if (after.length !== before.size || !after.every((t) => before.has(totalKey(t)) && sameUsage(before.get(totalKey(t))!, t))) return;
  const repriced = new Map(after.map((t) => [totalKey(t), t]));
  if (!keepRecordedCost(hours, before, repriced)) return;
  const remove = db.prepare('DELETE FROM activity_totals WHERE key = ?');
  const insert = db.prepare('INSERT INTO activity_totals (key, total) VALUES (?, ?)');
  const moveIdentity = db.prepare(`UPDATE usage_identities SET event = json_set(event,
    '$.totalStart', ?, '$.totalDay', ?, '$.costUsd', ?, '$.uncachedCostUsd', ?, '$.latencyCount', ?, '$.latencySumMs', ?, '$.ttftCount', ?, '$.ttftSumMs', ?,
    '$.decodeCount', ?, '$.decodeMs', ?, '$.decodeTokens', ?, '$.thinkingTokens', ?, '$.detail', json('true')) WHERE key = ?`);
  for (const t of existing) remove.run(rawKeys.get(storedTotalKey(t))!);
  for (const t of hours.values()) insert.run(storedTotalKey(t), JSON.stringify(t));
  for (const { id, event: e } of requests) {
    const start = localHourStart(Date.parse(e.at));
    // Seed ownership explicitly; a matching hour on a mixed day proves nothing by itself.
    rememberUsage(db, e, id, start);
    const counts = accountedUsage(e);
    const key = totalKey({ ...e, day });
    for (const k of RECORDED_COSTS) {
      const total = repriced.get(key)![k];
      counts[k] = total === 0 ? 0 : counts[k] * (before.get(key)![k] / total);
    }
    moveIdentity.run(start, day, counts.costUsd, counts.uncachedCostUsd, counts.latencyCount, counts.latencySumMs, counts.ttftCount, counts.ttftSumMs,
      counts.decodeCount, counts.decodeMs, counts.decodeTokens, e.thinkingTokens ?? null, identityKey(e));
  }
}

/** Scales each hour's cost so its day keeps the cost recorded then. False when there's no repriced cost to scale. */
function keepRecordedCost(hours: Map<string, ActivityTotal>, recorded: Map<string, ActivityTotal>, repriced: Map<string, ActivityTotal>): boolean {
  for (const k of RECORDED_COSTS) {
    for (const [key, day] of repriced) if (day[k] === 0 && recorded.get(key)![k] !== 0) return false;
  }
  for (const hour of hours.values()) {
    const key = totalKey(hour);
    // Detail costs are parts of costUsd, so they take its scale.
    const costScale = repriced.get(key)!.costUsd === 0 ? 0 : recorded.get(key)!.costUsd / repriced.get(key)!.costUsd;
    for (const k of DETAIL_COST_KEYS) hour[k] *= costScale;
    for (const k of RECORDED_COSTS) {
      const total = repriced.get(key)![k];
      hour[k] = total === 0 ? 0 : hour[k] * (recorded.get(key)![k] / total);
    }
  }
  return true;
}
