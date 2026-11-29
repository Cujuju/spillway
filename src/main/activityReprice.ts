import { addCounts, addEvent, DETAIL_COST_KEYS, emptyCounts, localDay, localHourStart } from '@shared/activityCounts';
import { priceTableSnapshot, repriceStart } from '@shared/modelPrices';
import type { ActivityCounts, ActivityEvent } from '@shared/types';
import type { Db } from './activityDb';
import { readTotalRows, storedTotalKey } from './activityTotals';
import { identityEvent, identityKey, type IdentityRow } from './usageLedger';
import { sameUsage, USAGE_MATCH_TOLERANCE_MS } from './usageMerge';

export const PRICE_TABLE_KEY = 'activity-price-table';
/** Independent imports need distinct markers even when no price snapshot exists. */
const INVALIDATION_BYTES = 16;
export function invalidateActivityPrices(db: Db): void {
  db.prepare('DELETE FROM meta WHERE key = ?').run(PRICE_TABLE_KEY);
  db.exec(`INSERT OR REPLACE INTO meta VALUES ('activity-price-invalidation', hex(randomblob(${INVALIDATION_BYTES})))`);
}
/** Sub-nanodollar differences are floating-point accumulation noise, not a price change. */
const COST_EPSILON_USD = 1e-9;
const equalCost = (a: number | undefined, b: number): boolean => typeof a === 'number' && Math.abs(a - b) <= COST_EPSILON_USD;
const COST_FIELDS = ['costUsd', 'uncachedCostUsd', 'unpricedRequests'] as const;
/** Unpriced requests are a pricing result, not evidence of retention completeness. */
const RETENTION_COUNTS = ['requests', 'failed', 'inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens'] as const;
const MODEL_DATE_SUFFIX = /-\d{8}$/;
const REPRICE_PAGE_CACHE_KIB = 128 * 1024;
// Batch checkpoints so adjacent days can share a write of the same database page.
const REPRICE_WAL_CHECKPOINT_KIB = 512 * 1024;
const BYTES_PER_KIB = 1024;
const IDENTITY_FIELDS = 'key, event, matched, source, at, provider, client, upstream_id';
const IDENTITY_COLUMNS = `rowid AS identityId, row_id, ${IDENTITY_FIELDS}`;
type StoredCosts = Partial<Pick<ActivityCounts, 'costUsd' | 'uncachedCostUsd'>>;
type Request = { id: number; day: string; event: string };
const sameCosts = (a: StoredCosts, b: Pick<ActivityCounts, 'costUsd' | 'uncachedCostUsd'>): boolean => equalCost(a.costUsd, b.costUsd) && equalCost(a.uncachedCostUsd, b.uncachedCostUsd);
type Identity = IdentityRow & { identityId: number };
type RepricedRequest = { id: number | null; identityIds: number[]; costUsd: number; uncachedCostUsd: number };
type CostWrite = Pick<RepricedRequest, 'costUsd' | 'uncachedCostUsd'> & { id: number };
type Group = { counts: ActivityCounts; requests: RepricedRequest[]; affected: boolean; misplaced: boolean };

/** Startup checks read only this marker; all scans belong to the repricing worker. */
export function activityPriceSnapshot(db: Db): string | null {
  return (db.prepare('SELECT value FROM meta WHERE key = ?').get(PRICE_TABLE_KEY) as { value: string } | undefined)?.value ?? null;
}

/** Commits newest local days first. A failed day leaves the snapshot pending for an idempotent retry. */
export function repriceActivity(db: Db): boolean {
  const next = priceTableSnapshot();
  let prev = activityPriceSnapshot(db);
  if (prev === next) return false;
  const invalidation = () => (db.prepare("SELECT value FROM meta WHERE key = 'activity-price-invalidation'").get() as { value: string } | undefined)?.value;
  const generation = db.transaction(() => {
    prev = activityPriceSnapshot(db);
    return invalidation();
  }).immediate();
  const changes = repriceStart(prev, next);
  let changed = false;
  if (changes.size) {
    const starts = [...changes.values()];
    const earliest = starts.includes(null) ? null : starts.filter((d): d is string => d !== null).sort()[0]!;
    // UTC price boundaries can fall on the preceding local day.
    const UTC_DAY_MS = 24 * 60 * 60 * 1000;
    const from = earliest === null ? null : new Date(Date.parse(earliest) - UTC_DAY_MS).toISOString().split('T')[0]!;
    const days = db.prepare(`SELECT DISTINCT day FROM requests${from === null ? '' : ' WHERE day >= ?'} ORDER BY day DESC`)
      .all(...(from === null ? [] : [from])) as { day: string }[];
    changed = repriceDays(db, changes, days);
  }
  db.transaction(() => {
    if (invalidation() === generation) db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(PRICE_TABLE_KEY, next);
  }).immediate();
  return changed;
}

function repriceDays(db: Db, changes: Map<string, string | null>, days: { day: string }[]): boolean {
  if (!days.length) return false;
  const totalChanges = db.prepare('SELECT total_changes() AS n');
  const repriceDay = db.transaction((day: string) => {
    const before = (totalChanges.get() as { n: number }).n;
    repriceRetained(db, changes, day);
    return (totalChanges.get() as { n: number }).n !== before;
  });
  const cacheSize = db.pragma('main.cache_size', { simple: true }) as number;
  const pageSize = db.pragma('main.page_size', { simple: true }) as number;
  const cacheKiB = cacheSize < 0 ? -cacheSize : cacheSize * pageSize / BYTES_PER_KIB;
  const expandCache = cacheKiB < REPRICE_PAGE_CACHE_KIB;
  const autoCheckpoint = db.pragma('wal_autocheckpoint', { simple: true }) as number;
  const batchCheckpoint = Math.ceil(REPRICE_WAL_CHECKPOINT_KIB * BYTES_PER_KIB / pageSize);
  const deferCheckpoint = autoCheckpoint > 0 && autoCheckpoint < batchCheckpoint;
  // Keep more of a day's encrypted data and index pages resident while rewriting costs.
  if (expandCache) db.pragma(`main.cache_size = -${REPRICE_PAGE_CACHE_KIB}`);
  let changed = false;
  try {
    if (deferCheckpoint) db.pragma(`wal_autocheckpoint = ${batchCheckpoint}`);
    for (const { day } of days) changed = repriceDay.immediate(day) || changed;
    return changed;
  } finally {
    if (expandCache) db.pragma(`main.cache_size = ${cacheSize}`);
    if (deferCheckpoint) {
      db.pragma(`wal_autocheckpoint = ${autoCheckpoint}`);
      // An active reader can hold frames for a later checkpoint.
      if (changed) db.pragma('main.wal_checkpoint(PASSIVE)');
    }
  }
}

function repriceRetained(db: Db, changes: Map<string, string | null>, day: string): void {
  const totals = readTotalRows(db, day);
  const totalKeys = new Set(totals.map(({ total }) => storedTotalKey(total)));
  const identity = db.prepare(`SELECT ${IDENTITY_COLUMNS} FROM usage_identities WHERE key = ?`);
  // Drive both branches from the covering day index, then merge in request order.
  const linkedBranch = (matched: 0 | 1) => `SELECT identityId, r.id AS row_id, ${IDENTITY_FIELDS}
    FROM day_requests AS r
    CROSS JOIN (SELECT ${IDENTITY_COLUMNS} FROM usage_identities${matched ? ' INDEXED BY usage_identity_row' : ''} WHERE matched = ${matched}) AS i ON i.row_id = r.id`;
  const linkedSql = `WITH day_requests AS NOT MATERIALIZED (SELECT id FROM requests INDEXED BY requests_by_day WHERE day = ?)
    ${linkedBranch(1)}
    UNION ALL
    ${linkedBranch(0)}
    ORDER BY row_id`;
  const linked = db.prepare(linkedSql).iterate(day) as IterableIterator<Identity>;
  let link = linked.next();
  const boundary = (db.prepare("SELECT value FROM meta WHERE key = 'first-matchable-proxy'").get() as { value: string } | undefined)?.value;
  const groups = new Map<string, Group>();
  const rows = db.prepare('SELECT id, day, event FROM requests INDEXED BY requests_by_day WHERE day = ? ORDER BY id').iterate(day) as Iterable<Request>;
  try {
    for (const row of rows) {
      const e = JSON.parse(row.event) as ActivityEvent & StoredCosts;
      e.source ??= 'proxy';
      e.client ??= null;
      e.cacheWriteTokens ??= 0;
      const model = (e.effectiveModel ?? e.model).trim().toLowerCase();
      const changedId = changes.has(model) ? model : model.replace(MODEL_DATE_SUFFIX, '');
      if (!changes.has(changedId)) continue;
      const related: Identity[] = [];
      while (!link.done && link.value.row_id <= row.id) {
        if (link.value.row_id === row.id) related.push(link.value);
        link = linked.next();
      }
      const eventKey = identityKey(e);
      // Older owners can have a missing or recycled row link.
      const owner = related.find((r) => r.key === eventKey) ?? identity.get(eventKey) as Identity | undefined;
      const ownerEvent = owner ? identityEvent(owner) as ActivityEvent & StoredCosts & { totalDay?: string; totalStart?: number | null } : undefined;
      let key: string;
      if (ownerEvent) {
        key = storedTotalKey({ ...ownerEvent, day: ownerEvent.totalDay ?? localDay(Date.parse(ownerEvent.at)), start: ownerEvent.totalStart ?? undefined });
      } else {
        const hourKey = storedTotalKey({ ...e, day: row.day, start: localHourStart(Date.parse(e.at)) });
        key = totalKeys.has(hourKey) ? hourKey : storedTotalKey({ ...e, day: row.day });
      }
      const group = groups.get(key) ?? { counts: emptyCounts(), requests: [], affected: false, misplaced: false };
      const costs = emptyCounts();
      addEvent(costs, e);
      addCounts(group.counts, costs);
      const identityIds = owner && ownerEvent && !sameCosts(ownerEvent, costs) ? [owner.identityId] : [];
      if (owner?.matched && owner.row_id === row.id) {
        for (const partner of related) {
          if (partner.matched !== 1 || partner.source === e.source) continue;
          const partnerEvent = identityEvent(partner) as ActivityEvent & StoredCosts;
          if (!sameCosts(partnerEvent, costs) && matchesPartner(partnerEvent, e, boundary)) identityIds.push(partner.identityId);
        }
      }
      const id = ('costUsd' in e || 'uncachedCostUsd' in e) && !sameCosts(e, costs) ? row.id : null;
      if (id !== null || identityIds.length) group.requests.push({ id, identityIds, costUsd: costs.costUsd, uncachedCostUsd: costs.uncachedCostUsd });
      const start = changes.get(changedId)!;
      group.affected ||= start === null || Date.parse(e.at) >= Date.parse(start);
      // A misplaced request cannot prove that the stored total is complete.
      group.misplaced ||= localDay(Date.parse(e.at)) !== row.day;
      groups.set(key, group);
    }
  } finally {
    linked.return?.();
  }
  const saveTotal = db.prepare(`UPDATE activity_totals SET total = json_set(total, '$.costUsd', ?, '$.uncachedCostUsd', ?, '$.unpricedRequests', ?${DETAIL_COST_KEYS.map((k) => `, '$.${k}', ?`).join('')}) WHERE key = ?`);
  const saveIdentity = db.prepare("UPDATE usage_identities SET event = json_set(event, '$.costUsd', ?, '$.uncachedCostUsd', ?) WHERE rowid = ?");
  const saveRequest = db.prepare("UPDATE requests SET event = json_set(event, '$.costUsd', ?, '$.uncachedCostUsd', ?) WHERE id = ? AND (json_type(event, '$.costUsd') IS NOT NULL OR json_type(event, '$.uncachedCostUsd') IS NOT NULL)");
  const identityWrites: CostWrite[] = [];
  const requestWrites: CostWrite[] = [];
  for (const { key, total } of totals) {
    const group = groups.get(storedTotalKey(total));
    if (!group?.affected || group.misplaced || !RETENTION_COUNTS.every((k) => total[k] === group.counts[k])) continue;
    if (!sameCosts(total, group.counts) || total.unpricedRequests !== group.counts.unpricedRequests) {
      saveTotal.run(...COST_FIELDS.map((k) => group.counts[k]), ...detailCosts(total, group.counts), key);
    }
    for (const { id, identityIds, costUsd, uncachedCostUsd } of group.requests) {
      for (const identityId of identityIds) identityWrites.push({ id: identityId, costUsd, uncachedCostUsd });
      if (id !== null) requestWrites.push({ id, costUsd, uncachedCostUsd });
    }
  }
  // Visit each table in row order. Stable sorting preserves repeated writes to one identity.
  const byId = (a: CostWrite, b: CostWrite) => a.id - b.id;
  for (const { id, costUsd, uncachedCostUsd } of identityWrites.sort(byId)) {
    saveIdentity.run(costUsd, uncachedCostUsd, id);
  }
  for (const { id, costUsd, uncachedCostUsd } of requestWrites.sort(byId)) {
    saveRequest.run(costUsd, uncachedCostUsd, id);
  }
}

/** A total whose every request carries detail takes the repriced detail costs; a partly detailed hour scales its own by the cost change. */
function detailCosts(total: ActivityCounts, repriced: ActivityCounts): number[] {
  if (total.detailRequests === total.requests) return DETAIL_COST_KEYS.map((k) => repriced[k]);
  const scale = total.costUsd === 0 ? 0 : repriced.costUsd / total.costUsd;
  return DETAIL_COST_KEYS.map((k) => (total[k] ?? 0) * scale);
}

/** Legacy matching requires a pre-boundary proxy, identical signature and nearby timestamps. */
function matchesPartner(a: ActivityEvent, b: ActivityEvent, boundary: string | undefined): boolean {
  if (sameUsage(a, b)) return true;
  const proxy = a.source === 'proxy' ? a : b;
  return !!boundary && !proxy.sessionId && !proxy.upstreamId && proxy.at < boundary
    && a.provider === b.provider && a.model === b.model
    && a.inputTokens === b.inputTokens && a.outputTokens === b.outputTokens
    && a.cachedTokens === b.cachedTokens && (a.cacheWriteTokens ?? 0) === (b.cacheWriteTokens ?? 0)
    && Math.abs(Date.parse(a.at) - Date.parse(b.at)) <= USAGE_MATCH_TOLERANCE_MS;
}
