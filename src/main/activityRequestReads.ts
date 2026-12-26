import { ACTIVITY_PAGE_SIZE, type ActivityDaySummary, type ActivityDayTotal, type ActivityPage, type ActivityPageQuery, type ProxyCoverage, type StoredActivityEvent } from '@shared/types';
import { EVERY_REQUEST, inScope, normalizeScope, type ActivityScope } from '@shared/activityScope';
import { ACCOUNT_KEY_SQL, CLIENT_KEY_SQL, DAY_KEY, PROXY_PAGE_INDEX, SOURCE_KEY_SQL, type Db } from './activityDb';
import { toStored, type RequestRow } from './activityRequestRow';
import { connectionStatements } from './connectionStatements';
import { pruningBefore, retainedDaySql } from './requestPrune';

type KeyDrive = { kind: 'account' | 'client'; index: 'requests_by_account' | 'requests_by_client'; keySql: string; keys: readonly string[]; rest: ActivityScope };
type DaySummaryRow = Pick<ActivityDaySummary, 'day' | 'requests' | 'failed' | 'newestId'>;

const daySeekStatements = (index: string, keySql: string) => ({
  firstDay: `SELECT day, id FROM requests INDEXED BY ${index} WHERE ${keySql} = ? AND day >= ? ORDER BY day DESC, id DESC LIMIT 1`,
  prevDay: `SELECT day, id FROM requests INDEXED BY ${index} WHERE ${keySql} = ? AND day >= ? AND day < ? ORDER BY day DESC, id DESC LIMIT 1`,
  dayMaxBefore: `SELECT id FROM requests INDEXED BY ${index} WHERE ${keySql} = ? AND day = ? AND id < ? ORDER BY id DESC LIMIT 1`,
});
const accountSeekFor = connectionStatements(daySeekStatements('requests_by_account', ACCOUNT_KEY_SQL));
const clientSeekFor = connectionStatements(daySeekStatements('requests_by_client', CLIENT_KEY_SQL));
const tempRequestsViewFor = connectionStatements({
  exists: "SELECT 1 FROM temp.sqlite_master WHERE type = 'view' AND name = 'requests'",
});

const hasEmptyKeyScope = (scope: ActivityScope): boolean =>
  scope.accounts?.length === 0 || scope.clients?.length === 0 || scope.efforts?.length === 0;

/** Picks the smaller scoped key list so its `(key, day, id)` index drives day-ordered reads without temp sorts. */
function keyDrive(scope: ActivityScope): KeyDrive | null {
  const { accounts, clients } = scope;
  if (accounts === null && clients === null) return null;
  if (clients === null || (accounts !== null && accounts.length <= clients.length)) {
    return { kind: 'account', index: 'requests_by_account', keySql: ACCOUNT_KEY_SQL, keys: accounts!, rest: { ...scope, accounts: null } };
  }
  return { kind: 'client', index: 'requests_by_client', keySql: CLIENT_KEY_SQL, keys: clients, rest: { ...scope, clients: null } };
}

/** Renderer input arrives untyped over IPC. */
function normalizeQuery(q: Partial<ActivityPageQuery> | undefined): Required<ActivityPageQuery> | null {
  const day = q?.day ?? null;
  const before = q?.before ?? null;
  if (day !== null && (typeof day !== 'string' || !DAY_KEY.test(day))) return null;
  if (before !== null && !Number.isSafeInteger(before)) return null;
  const limit = q?.limit ?? ACTIVITY_PAGE_SIZE;
  if (!Number.isSafeInteger(limit) || limit <= 0) return null;
  return { day, failedOnly: q?.failedOnly === true, scope: normalizeScope(q?.scope), before, limit: Math.min(limit, ACTIVITY_PAGE_SIZE) };
}

/** SQL condition limiting requests to `scope`'s accounts and clients; null when every request is in scope. */
export function scopeClause(scope: ActivityScope): { sql: string; params: string[] } | null {
  const parts: string[] = scope.source === 'proxy' ? [`${SOURCE_KEY_SQL} = 'proxy'`] : [];
  const params: string[] = [];
  for (const [keySql, keys] of [[ACCOUNT_KEY_SQL, scope.accounts], [CLIENT_KEY_SQL, scope.clients], ["coalesce(json_extract(event, '$.reasoningEffort'), '')", scope.efforts ?? null]] as const) {
    if (keys === null) continue;
    parts.push(`${keySql} IN (${keys.map(() => '?').join(', ')})`);
    params.push(...keys);
  }
  return parts.length ? { sql: parts.join(' AND '), params } : null;
}

/** Pages all retained days for an account or client scope via per-(key, day) index seeks, highest id first, stopping once no stream can beat the page cutoff (#606). */
function scopedAllDaysPage(db: Db, q: Required<ActivityPageQuery>, drive: KeyDrive): ActivityPage {
  const run = (): ActivityPage => {
    const cutoffDay = pruningBefore(db) ?? '';
    const seek = drive.kind === 'account' ? accountSeekFor(db) : clientSeekFor(db);
    const streams: { key: string; day: string; maxId: number }[] = [];
    for (const key of drive.keys) {
      let row = seek.firstDay.get(key, cutoffDay) as { day: string; id: number } | undefined;
      while (row) {
        const maxId = q.before === null || row.id < q.before
          ? row.id
          : (seek.dayMaxBefore.get(key, row.day, q.before) as { id: number } | undefined)?.id;
        if (maxId !== undefined) streams.push({ key, day: row.day, maxId });
        row = seek.prevDay.get(key, cutoffDay, row.day) as { day: string; id: number } | undefined;
      }
    }
    if (!streams.length) return { events: [], more: false };
    streams.sort((a, b) => b.maxId - a.maxId);

    const baseWhere: string[] = [`${drive.keySql} = ?`, 'day = ?'];
    const extraParams: (string | number)[] = [];
    if (q.before !== null) {
      baseWhere.push('id < ?');
      extraParams.push(q.before);
    }
    const restClause = scopeClause(drive.rest);
    if (restClause) {
      baseWhere.push(restClause.sql);
      extraParams.push(...restClause.params);
    }
    const baseSql = `SELECT id, event FROM requests INDEXED BY ${drive.index} WHERE ${baseWhere.join(' AND ')}`;
    const readStream = db.prepare(`${baseSql} ORDER BY id DESC LIMIT ?`);
    let readStreamAbove: ReturnType<Db['prepare']> | null = null;

    const limit = q.limit + 1;
    let kept: RequestRow[] = [];
    let cutoff: number | null = null;
    for (const stream of streams) {
      if (cutoff !== null && stream.maxId <= cutoff) break;
      let higher = 0;
      while (higher < kept.length && kept[higher]!.id > stream.maxId) higher++;
      const need = limit - higher;
      const rows = (cutoff === null
        ? readStream.all(stream.key, stream.day, ...extraParams, need)
        : (readStreamAbove ??= db.prepare(`${baseSql} AND id > ? ORDER BY id DESC LIMIT ?`)).all(stream.key, stream.day, ...extraParams, cutoff, need)) as RequestRow[];
      if (!rows.length) continue;
      kept = [...kept, ...rows].sort((a, b) => b.id - a.id).slice(0, limit);
      if (kept.length === limit) cutoff = kept[limit - 1]!.id;
    }
    return { events: kept.slice(0, q.limit).map(toStored), more: kept.length > q.limit };
  };
  return db.inTransaction ? run() : db.transaction(run)();
}

// Row IDs are only chronological within one database. Use the timestamp and a unique tie breaker for shared pages.
const REQUEST_TIME = "unixepoch(json_extract(event,'$.at'),'subsec')";
const historyOrder = `${REQUEST_TIME} DESC, id DESC`;
export function requestPage(openDb: () => Db, query: ActivityPageQuery, shared = false): ActivityPage {
  const q = normalizeQuery(query);
  if (!q || hasEmptyKeyScope(q.scope)) return { events: [], more: false };
  // Failures are few: their partial index finds a page faster than reading every row of an account, client or source.
  const useFailedIndex = !shared && q.day === null && q.failedOnly;
  if (!shared && q.day === null && !useFailedIndex) {
    const drive = keyDrive(q.scope);
    if (drive) return scopedAllDaysPage(openDb(), q, drive);
  }
  const where: string[] = [retainedDaySql()];
  const params: (string | number)[] = [];
  if (q.day !== null) {
    where.push('day = ?');
    params.push(q.day);
  }
  if (q.failedOnly) where.push('failed = 1');
  const scope = scopeClause(q.scope);
  if (scope) {
    where.push(scope.sql);
    params.push(...scope.params);
  }
  if (q.before !== null) {
    where.push(shared ? `(${REQUEST_TIME},id) < (SELECT ${REQUEST_TIME},id FROM requests WHERE id=?)` : 'id < ?');
    params.push(q.before);
  }
  const filter = `WHERE ${where.join(' AND ')}`;
  // Without stats the planner sorts every retained proxy row via requests_by_source; proxy_page scans id order directly even with effort filters.
  const useProxyIndex = !shared && q.day === null && q.scope.source === 'proxy' && q.scope.accounts === null && q.scope.clients === null;
  const index = useFailedIndex ? 'requests_failed' : useProxyIndex ? PROXY_PAGE_INDEX : null;
  // One extra row says whether another page follows.
  const rows = openDb().prepare(`SELECT id, event FROM requests${index ? ` INDEXED BY ${index}` : ''} ${filter} ORDER BY ${shared ? historyOrder : 'id DESC'} LIMIT ?`).all(...params, q.limit + 1) as RequestRow[];
  return { events: rows.slice(0, q.limit).map(toStored), more: rows.length > q.limit };
}

function mergeDaySummary(byDay: Map<string, DaySummaryRow>, day: string, requests: number, failed: number, newestId: number): void {
  const existing = byDay.get(day);
  if (existing) {
    existing.requests += requests;
    existing.failed += failed;
    if (newestId > existing.newestId) existing.newestId = newestId;
  } else byDay.set(day, { day, requests, failed, newestId });
}

function readDaySummaryRows(db: Db, scope: ActivityScope): DaySummaryRow[] {
  if (tempRequestsViewFor(db).exists.get()) {
    // Shared UNION ALL view cannot satisfy GROUP BY day from an index; stream and aggregate in JS.
    const clause = scopeClause(scope);
    const byDay = new Map<string, DaySummaryRow>();
    const rows = db.prepare(`SELECT day, failed, id FROM requests WHERE ${retainedDaySql()}${clause ? ` AND ${clause.sql}` : ''}`)
      .iterate(...(clause?.params ?? [])) as Iterable<{ day: string; failed: number; id: number }>;
    for (const r of rows) mergeDaySummary(byDay, r.day, 1, r.failed, r.id);
    return [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  }
  const drive = keyDrive(scope);
  if (drive && !scope.efforts) {
    // Covering indexes hold every column here, so no request row is read or its JSON parsed.
    const { accounts, clients } = scope;
    const proxy = scope.source === 'proxy';
    const members = ([['requests_by_account', ACCOUNT_KEY_SQL, accounts], ['requests_by_client', CLIENT_KEY_SQL, clients]] as const)
      .flatMap(([index, keySql, keys]) => (keys ? [{ keys, sql: `id IN (SELECT id FROM requests INDEXED BY ${index} WHERE ${keySql} IN (${keys.map(() => '?').join(', ')}))` }] : []));
    return db.prepare(`SELECT day, count(*) AS requests, sum(failed) AS failed, max(id) AS newestId
      FROM requests INDEXED BY ${proxy ? 'requests_by_source' : 'requests_day_summary'}
      WHERE ${proxy ? `${SOURCE_KEY_SQL} = 'proxy' AND ` : ''}${retainedDaySql()} AND ${members.map((m) => m.sql).join(' AND ')}
      GROUP BY day ORDER BY day DESC`).all(...members.flatMap((m) => m.keys)) as DaySummaryRow[];
  }
  if (drive) {
    // Per-key GROUP BY follows the index's day order; multi-key IN(...) would build a temp B-tree over every matching row.
    const rest = scopeClause(drive.rest);
    const stmt = db.prepare(`SELECT day, count(*) AS requests, sum(failed) AS failed, max(id) AS newestId
      FROM requests INDEXED BY ${drive.index}
      WHERE ${drive.keySql} = ? AND ${retainedDaySql()}${rest ? ` AND ${rest.sql}` : ''}
      GROUP BY day ORDER BY day DESC`);
    const restParams = rest?.params ?? [];
    if (drive.keys.length === 1) return stmt.all(drive.keys[0]!, ...restParams) as DaySummaryRow[];
    const byDay = new Map<string, DaySummaryRow>();
    for (const key of drive.keys) {
      for (const r of stmt.all(key, ...restParams) as DaySummaryRow[]) mergeDaySummary(byDay, r.day, r.requests, r.failed, r.newestId);
    }
    return [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  }
  const clause = scopeClause(scope);
  const sql = `SELECT day, count(*) AS requests, sum(failed) AS failed, max(id) AS newestId FROM requests WHERE ${retainedDaySql()}${clause ? ` AND ${clause.sql}` : ''} GROUP BY day ORDER BY day DESC`;
  return db.prepare(sql).all(...(clause?.params ?? [])) as DaySummaryRow[];
}

/** Each day with stored requests in `scope`, newest first; cost comes from the day's totals. */
export function requestDaySummaries(openDb: () => Db, totalsList: () => ActivityDayTotal[], rawScope: ActivityScope = EVERY_REQUEST): ActivityDaySummary[] {
  const scope = normalizeScope(rawScope);
  if (hasEmptyKeyScope(scope)) return [];
  // One WAL read snapshot keeps request counts, newestId and totals consistent with concurrent writes.
  const db = openDb();
  return db.transaction(() => {
    const rows = readDaySummaryRows(db, scope);
    const cost = new Map<string, Pick<ActivityDaySummary, 'costUsd' | 'unpricedRequests'>>();
    for (const t of totalsList()) {
      if (!inScope(scope, t)) continue;
      const c = cost.get(t.day) ?? { costUsd: 0, unpricedRequests: 0 };
      c.costUsd += t.costUsd;
      c.unpricedRequests += t.unpricedRequests;
      cost.set(t.day, c);
    }
    return rows.map((r) => ({ ...r, ...(cost.get(r.day) ?? { costUsd: 0, unpricedRequests: 0 }) }));
  })();
}

/** Days with stored requests, newest first. */
export function requestDays(db: Db): string[] {
  return (db.prepare(`SELECT DISTINCT day FROM requests WHERE ${retainedDaySql()} ORDER BY day DESC`).all() as { day: string }[]).map((r) => r.day);
}

/** All of one day's requests in `scope`, newest first. */
export function requestDay(openDb: () => Db, day: string, failedOnly = false, scope: ActivityScope = EVERY_REQUEST, shared = false): StoredActivityEvent[] {
  if (typeof day !== 'string' || !DAY_KEY.test(day)) return [];
  const clause = scopeClause(normalizeScope(scope));
  const sql = `SELECT id, event FROM requests WHERE day = ? AND ${retainedDaySql()}${failedOnly === true ? ' AND failed = 1' : ''}${clause ? ` AND ${clause.sql}` : ''} ORDER BY ${shared ? historyOrder : 'id DESC'}`;
  return (openDb().prepare(sql).all(day, ...(clause?.params ?? [])) as RequestRow[]).map(toStored);
}

/**
 * Coverage starts at the first proxy record carrying a session or response ID; earlier client-log rows are excluded.
 */
export function proxyCoverage(db: Db): ProxyCoverage {
  const first = (db.prepare("SELECT value FROM meta WHERE key = 'first-matchable-proxy'").get() as { value: string } | undefined)?.value ?? null;
  if (first === null) return { since: null, clients: [] };
  const since = Date.parse(first);
  const rows = db.prepare(`SELECT provider, client,
    count(*) AS requests, sum(matched) AS viaProxy FROM usage_identities INDEXED BY usage_coverage_groups
    WHERE source = 'client-log' AND at >= ? GROUP BY provider, client ORDER BY requests DESC`)
    .all(first) as ProxyCoverage['clients'];
  return { since, clients: rows };
}
