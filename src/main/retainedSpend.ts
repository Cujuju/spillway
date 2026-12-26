import { localDay } from '@shared/activityCounts';
import { billingTier, priceTableSnapshot, tokenCost } from '@shared/modelPrices';
import type { Db } from './activityDb';
import { connectionStatements } from './connectionStatements';
import { firstAfter, firstAtOrAfter, type AccountSpend, type SpendEvent } from './quotaSpend';
import { MAX_INCREMENTAL_ROWS, type RequestWindow } from './retainedTurns';

/** Allow one minute after a request finishes for quota telemetry to reflect its usage. */
const QUOTA_REPORTING_LAG_MS = 60_000;
/** One log per connection: TEMP objects belong to a connection, and so does this cache. */
const CHANGE_LOG = 'quota_spend_changes';

interface RawRequestRow {
  id: number; day: string;
  at: string | null; authIndex: string | null; provider: string | null; model: string | null;
  latencyMs: number | null;
  costUsd: number | null; inputTokens: number | null; outputTokens: number | null;
  cachedTokens: number | null; cacheWriteTokens: number | null; cacheWrite1hTokens?: number | null;
  cacheWriteLongTokens?: number | null; tier?: string | null;
}
interface SpendRow { authIndex: string; event: SpendEvent }

const COLUMNS = `id, day, json_extract(event, '$.at') AS at, json_extract(event, '$.authIndex') AS authIndex,
  json_extract(event, '$.provider') AS provider, coalesce(json_extract(event, '$.effectiveModel'), json_extract(event, '$.model')) AS model,
  json_extract(event, '$.latencyMs') AS latencyMs,
  json_extract(event, '$.costUsd') AS costUsd, json_extract(event, '$.inputTokens') AS inputTokens,
  json_extract(event, '$.outputTokens') AS outputTokens, json_extract(event, '$.cachedTokens') AS cachedTokens,
  json_extract(event, '$.cacheWriteTokens') AS cacheWriteTokens, json_extract(event, '$.cacheWrite1hTokens') AS cacheWrite1hTokens,
  json_extract(event, '$.cacheWriteLongTokens') AS cacheWriteLongTokens, json_extract(event, '$.tier') AS tier`;
/** The initial load searches days. Incremental updates search rowids. */
export const RETAINED_SPEND_SQL = {
  fromDay: `SELECT ${COLUMNS} FROM requests WHERE day >= ?`,
  beforeWindow: `SELECT ${COLUMNS} FROM requests WHERE day >= ? AND day < ?`,
  afterWindow: `SELECT ${COLUMNS} FROM requests WHERE day > ?`,
  // New rows take ids above the top rowid re-read at each refresh; an id freed and reused before then is in the change log.
  after: `SELECT ${COLUMNS} FROM requests WHERE id > ?`,
  byIds: `SELECT ${COLUMNS} FROM requests WHERE id IN (SELECT value FROM json_each(?))`,
  maxId: 'SELECT coalesce(max(id), 0) AS id FROM requests',
  logExists: `SELECT 1 FROM temp.sqlite_master WHERE type = 'table' AND name = '${CHANGE_LOG}'`,
};
const statementsFor = connectionStatements(RETAINED_SPEND_SQL);

export function decodeSpend(r: Omit<RawRequestRow, 'id' | 'day'>): SpendRow | null {
  return priceSpend(r, r.model, r.costUsd);
}

function priceSpend(r: Omit<RawRequestRow, 'id' | 'day' | 'costUsd'>, model: string | null, recordedCost?: number | null): SpendRow | null {
  if (!r.authIndex || !r.at || !r.provider || !model) return null;
  const atMs = Date.parse(r.at);
  if (!Number.isFinite(atMs)) return null;
  const costUsd = typeof recordedCost === 'number' && Number.isFinite(recordedCost)
    ? recordedCost
    : tokenCost(r.provider, model, r.at, {
        inputTokens: r.inputTokens ?? 0, outputTokens: r.outputTokens ?? 0, cachedTokens: r.cachedTokens ?? 0,
        cacheWriteTokens: r.cacheWriteTokens ?? 0, cacheWrite1hTokens: r.cacheWrite1hTokens, cacheWriteLongTokens: r.cacheWriteLongTokens,
        tier: billingTier(r.tier),
      })?.usd ?? null;
  const durationMs = Number.isFinite(r.latencyMs) && r.latencyMs! > 0 ? r.latencyMs! : 0;
  return { authIndex: r.authIndex, event: { atMs, settledAtMs: atMs + durationMs + QUOTA_REPORTING_LAG_MS, provider: r.provider, model, costUsd } };
}

/**
 * Logs updated and deleted request ids, capped one row past MAX_INCREMENTAL_ROWS. False when the log was missing
 * (first use, or a rollback removed it), so earlier changes may be unlogged.
 */
function ensureChangeLog(db: Db): boolean {
  if (statementsFor(db).logExists.get()) return true;
  const record = (side: 'OLD' | 'NEW') => `INSERT INTO ${CHANGE_LOG} (id) SELECT ${side}.id
    WHERE coalesce((SELECT max(rowid) FROM ${CHANGE_LOG}), 0) <= ${MAX_INCREMENTAL_ROWS}
      AND NOT EXISTS (SELECT 1 FROM ${CHANGE_LOG} WHERE id = ${side}.id);`;
  db.exec(`CREATE TEMP TABLE ${CHANGE_LOG} (id INTEGER NOT NULL UNIQUE);
    CREATE TEMP TRIGGER ${CHANGE_LOG}_update AFTER UPDATE ON main.requests BEGIN ${record('OLD')} ${record('NEW')} END;
    CREATE TEMP TRIGGER ${CHANGE_LOG}_delete AFTER DELETE ON main.requests BEGIN ${record('OLD')} END;`);
  return false;
}

/** Spend of every request stored on `fromDay` or later, kept current from the change log and new rowids. */
class RetainedSpend {
  private rows = new Map<number, SpendRow>();
  private byAuth: Map<string, SpendEvent[]> | null = null;
  private maxId: number;
  private drain;

  /** Rows stored without a cost are priced from this table. */
  readonly prices = priceTableSnapshot();

  constructor(private db: Db, readonly fromDay: string, readonly version: number, window?: RequestWindow) {
    const s = statementsFor(db);
    this.drain = db.prepare(`DELETE FROM temp.${CHANGE_LOG} RETURNING id`);
    this.drain.run();
    this.maxId = (s.maxId.get() as { id: number }).id;
    if (!window || window.days.to < fromDay) {
      for (const r of s.fromDay.all(fromDay) as RawRequestRow[]) this.add(r);
      return;
    }
    // Compare decoded every request in these days in this transaction. Quota history can extend past either end.
    const { from, to } = window.days;
    if (fromDay < from) for (const r of s.beforeWindow.all(fromDay, from) as RawRequestRow[]) this.add(r);
    for (const { id, day, request, recordedCost } of window.rows) {
      if (day < fromDay) continue;
      const row = priceSpend(request, request.effectiveModel ?? request.model, recordedCost);
      if (row) this.rows.set(id, row);
    }
    for (const r of s.afterWindow.all(to) as RawRequestRow[]) this.add(r);
  }

  private add(r: RawRequestRow): void {
    const row = r.day >= this.fromDay ? decodeSpend(r) : null;
    if (row) this.rows.set(r.id, row);
  }

  /** False when more rows changed than applying them one by one is worth. */
  refresh(): boolean {
    const changed = (this.drain.all() as { id: number }[]).map((r) => r.id);
    if (changed.length > MAX_INCREMENTAL_ROWS) return false;
    const s = statementsFor(this.db);
    const replaced = changed.length ? s.byIds.all(JSON.stringify(changed)) as RawRequestRow[] : [];
    const added = s.after.all(this.maxId) as RawRequestRow[];
    if (!changed.length && !added.length) return true;
    for (const id of changed) this.rows.delete(id);
    for (const r of replaced) this.add(r);
    for (const r of added) this.add(r);
    // Deletes can lower the top rowid; later inserts reuse ids above it without a log entry.
    this.maxId = (s.maxId.get() as { id: number }).id;
    this.byAuth = null;
    return true;
  }

  /** Per account, sorted by start time. A change builds new lists, so window indexes keyed by a list stay valid. */
  events(): Map<string, SpendEvent[]> {
    if (this.byAuth) return this.byAuth;
    const byAuth = new Map<string, SpendEvent[]>();
    for (const { authIndex, event } of this.rows.values()) {
      const list = byAuth.get(authIndex);
      if (list) list.push(event); else byAuth.set(authIndex, [event]);
    }
    for (const list of byAuth.values()) list.sort((a, b) => a.atMs - b.atMs);
    this.byAuth = byAuth;
    return byAuth;
  }
}

// Kept for the connection's life (one small record per request in the history span), so no call rescans requests.
const held = new WeakMap<Db, RetainedSpend>();

export function invalidateSpend(db: Db): void { held.delete(db); }

function retainedSpend(db: Db, fromDay: string, window?: RequestWindow): RetainedSpend {
  // Another connection's commit (an import) bypasses this connection's TEMP triggers.
  const version = Number(db.pragma('data_version', { simple: true }));
  const logIntact = ensureChangeLog(db);
  const cached = held.get(db);
  // A cache from an earlier day holds every later day too; callers bound events by time (AccountSpend).
  if (logIntact && cached && cached.fromDay <= fromDay && cached.version === version && cached.prices === priceTableSnapshot() && cached.refresh()) return cached;
  const next = new RetainedSpend(db, fromDay, version, window);
  held.set(db, next);
  return next;
}

/** Retained request costs by `authIndex`, for accounts with a request in `[fromMs, toMs]`. */
export function loadSpendByAuth(db: Db, fromMs: number, toMs: number, authIndices: ReadonlySet<string>, window?: RequestWindow): Map<string, AccountSpend> {
  const byAuth = new Map<string, AccountSpend>();
  if (authIndices.size === 0 || fromMs > toMs) return byAuth;
  // A read transaction: a rollback can then only restore drained log rows, which reapply unchanged.
  const load = () => {
    for (const [authIndex, events] of retainedSpend(db, localDay(fromMs), window).events()) {
      if (!authIndices.has(authIndex)) continue;
      if (firstAfter(events, toMs) > firstAtOrAfter(events, fromMs)) byAuth.set(authIndex, { events, fromMs, toMs });
    }
  };
  if (db.inTransaction) load(); else db.transaction(load)();
  return byAuth;
}
