import { ACTIVITY_PAGE_SIZE, type ActivityDaySummary, type ActivityDayTotal, type ActivityPage, type ActivityPageQuery, type ProxyCoverage, type StoredActivityEvent } from '@shared/types';
import { EVERY_REQUEST, inScope, normalizeScope, type ActivityScope } from '@shared/activityScope';
import { ACCOUNT_KEY_SQL, CLIENT_KEY_SQL, DAY_KEY, PROXY_PAGE_INDEX, SOURCE_KEY_SQL, type Db } from './activityDb';
import { toStored, type RequestRow } from './activityRequestRow';
import { retainedDaySql } from './requestPrune';

/** Renderer input arrives untyped over IPC. */
function normalizeQuery(q: Partial<ActivityPageQuery> | undefined): ActivityPageQuery | null {
  const day = q?.day ?? null;
  const before = q?.before ?? null;
  if (day !== null && (typeof day !== 'string' || !DAY_KEY.test(day))) return null;
  if (before !== null && !Number.isSafeInteger(before)) return null;
  return { day, failedOnly: q?.failedOnly === true, scope: normalizeScope(q?.scope), before };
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

// Row IDs are only chronological within one database. Use the timestamp and a unique tie breaker for shared pages.
const REQUEST_TIME = "unixepoch(json_extract(event,'$.at'),'subsec')";
const historyOrder = `${REQUEST_TIME} DESC, id DESC`;
export function requestPage(openDb: () => Db, query: ActivityPageQuery, shared = false): ActivityPage {
  const q = normalizeQuery(query);
  if (!q) return { events: [], more: false };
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
  // Without stats the planner sorts every retained proxy row; account, client and effort filters keep its choice, as rare ones would scan the proxy index.
  const proxyOnly = !shared && q.day === null && q.scope.source === 'proxy' && q.scope.accounts === null && q.scope.clients === null && q.scope.efforts == null;
  // One extra row says whether another page follows.
  const rows = openDb().prepare(`SELECT id, event FROM requests${proxyOnly ? ` INDEXED BY ${PROXY_PAGE_INDEX}` : ''} ${filter} ORDER BY ${shared ? historyOrder : 'id DESC'} LIMIT ?`).all(...params, ACTIVITY_PAGE_SIZE + 1) as RequestRow[];
  return { events: rows.slice(0, ACTIVITY_PAGE_SIZE).map(toStored), more: rows.length > ACTIVITY_PAGE_SIZE };
}

/** Each day with stored requests in `scope`, newest first; cost comes from the day's totals. */
export function requestDaySummaries(openDb: () => Db, totalsList: () => ActivityDayTotal[], rawScope: ActivityScope = EVERY_REQUEST): ActivityDaySummary[] {
  const scope = normalizeScope(rawScope);
  const clause = scopeClause(scope);
  const sql = `SELECT day, count(*) AS requests, sum(failed) AS failed, max(id) AS newestId FROM requests WHERE ${retainedDaySql()}${clause ? ` AND ${clause.sql}` : ''} GROUP BY day ORDER BY day DESC`;
  // One WAL read snapshot keeps request counts, newestId and totals consistent with concurrent writes.
  const db = openDb();
  return db.transaction(() => {
    const rows = db.prepare(sql).all(...(clause?.params ?? [])) as Pick<ActivityDaySummary, 'day' | 'requests' | 'failed' | 'newestId'>[];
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
