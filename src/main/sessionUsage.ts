import { addCounts, emptyCounts } from '@shared/activityCounts';
import { windowAppliesToModel, windowPriority, type QuotaWindowSummary } from '@shared/quotaValue';
import { promptTokens, uncachedInputTokens } from '@shared/modelPrices';
import { normalizeSessionSetQuery, type ModelUsage, type QuotaShare, type SessionCounts, type SessionSetReport, type SessionSetStatus, type SessionUsage } from '@shared/sessionUsage';
import type { ActivityEvent } from '@shared/types';
import { PARENT_SESSION_SQL, IDENTITY_BY_ROW_INDEX, type Db } from './activityDb';
import { RETAINED_IDENTITY_MATCH } from './activityTransfer';
import { connectionStatements } from './connectionStatements';
import { estimateQuotaWindows, type QuotaContext } from './quotaValue';
import { accountedUsage, countedUsage, identityEvent, identityKeySql, type IdentityRow } from './usageLedger';
import { fallbackSessionRange, sameUsage, withinLegacyMatchWindow } from './usageMerge';
import { oldestRetainedDay, retainedDaySql } from './requestPrune';

const SESSION_SQL = `json_extract(event, '$.sessionId')`;
/** The `:agent:` identity form names a subagent of the session before it (docs/desktop-api.md in the fork). */
const AGENT_INFIX = ':agent:';
/** The byte after ':' bounds a prefix range: every `<session>:agent:…` sorts in [`<session>:agent:`, `<session>:agent;`). */
const agentRange = (session: string): [string, string] => [`${session}${AGENT_INFIX}`, `${session}:agent;`];

/** Each searches an index: requests_by_conversation and requests_trace_session lead with the session, requests_by_parent with the parent, usage_identity_session with fallback_key. */
export const SESSION_USAGE_SQL = {
  rows: `SELECT requests.event, i.event -> '$.costUsd' AS cost, i.event -> '$.uncachedCostUsd' AS uncached
    FROM requests LEFT JOIN usage_identities AS i INDEXED BY ${IDENTITY_BY_ROW_INDEX} ON i.row_id = requests.id AND i.key = ${identityKeySql('requests.event')}
    WHERE ${SESSION_SQL.replace('event', 'requests.event')} IN (SELECT value FROM json_each(?)) AND ${retainedDaySql('requests.day')}`,
  children: `SELECT DISTINCT ${SESSION_SQL} AS id FROM requests WHERE ${PARENT_SESSION_SQL} IN (SELECT value FROM json_each(?)) AND ${retainedDaySql()}`,
  agents: `SELECT DISTINCT ${SESSION_SQL} AS id FROM requests WHERE ${SESSION_SQL} >= ? AND ${SESSION_SQL} < ? AND ${retainedDaySql()}`,
  // Matched client logs follow their proxy twin's row; reused row IDs (count != 1) are resolved against the retained proxy.
  expired: `SELECT u.* FROM usage_identities AS u WHERE u.fallback_key >= ? AND u.fallback_key < ?
    AND CASE WHEN u.source = 'client-log' AND u.matched = 1
      THEN (SELECT count(*) FROM usage_identities AS p INDEXED BY ${IDENTITY_BY_ROW_INDEX}
          WHERE p.row_id = u.row_id AND p.source = 'proxy' AND p.matched = 1) != 1
        OR NOT EXISTS (SELECT 1 FROM usage_identities AS p INDEXED BY ${IDENTITY_BY_ROW_INDEX} JOIN requests AS r ON r.id = p.row_id
          WHERE p.row_id = u.row_id AND p.source = 'proxy' AND p.matched = 1 AND ${RETAINED_IDENTITY_MATCH.replaceAll('u.', 'p.')})
      ELSE NOT EXISTS (SELECT 1 FROM requests AS r WHERE ${RETAINED_IDENTITY_MATCH})
    END`,
  retainedProxy: `SELECT p.* FROM usage_identities AS p INDEXED BY ${IDENTITY_BY_ROW_INDEX} JOIN requests AS r ON r.id = p.row_id
    WHERE p.row_id = ? AND p.source = 'proxy' AND p.matched = 1 AND ${RETAINED_IDENTITY_MATCH.replaceAll('u.', 'p.')}`,
  matchedByRow: `SELECT u.* FROM usage_identities AS u INDEXED BY ${IDENTITY_BY_ROW_INDEX}
    WHERE u.row_id = ? AND u.matched = 1`,
};
const statementsFor = connectionStatements(SESSION_USAGE_SQL);

type Statements = ReturnType<typeof statementsFor>;
/** The ledger's recorded cost as JSON text (`->`); null when the request has no identity or the field is absent. */
const ledgerNumber = (json: string | null): number | null => { const v: unknown = json === null ? null : JSON.parse(json); return typeof v === 'number' ? v : null; };
const ids = (rows: unknown[]) => (rows as { id: string | null }[]).flatMap((r) => (r.id ? [r.id] : []));

/** Each root's descendants by recorded parent links and the `:agent:` form; the first root to reach a session claims it. */
function closure(s: Statements, roots: string[]) {
  const rootOf = new Map<string, string>();
  const rootsWithDescendants = new Set<string>();
  for (const root of roots) {
    if (rootOf.has(root)) continue;
    rootOf.set(root, root);
    let frontier = [root];
    while (frontier.length) {
      const found = [...ids(s.children.all(JSON.stringify(frontier))), ...frontier.flatMap((id) => ids(s.agents.all(...agentRange(id))))];
      if (frontier[0] === root && found.length > 0) rootsWithDescendants.add(root);
      frontier = [...new Set(found)].filter((id) => !rootOf.has(id));
      for (const id of frontier) rootOf.set(id, root);
    }
  }
  return { rootOf, rootsWithDescendants };
}

/** True when `session` is in the set or is an `:agent:` subagent of a member. */
const inSet = (rootOf: ReadonlyMap<string, string>, session: string | null): boolean => !!session
  && (rootOf.has(session) || [...rootOf.keys()].some((m) => session.startsWith(`${m}${AGENT_INFIX}`)));

/** True when a proxy and client identity could have paired via sameUsage or legacy token+time matching. */
function canPairFallback(p: ActivityEvent, c: ActivityEvent): boolean {
  if (sameUsage(c, p)) return true;
  return !p.upstreamId && !p.sessionId && p.provider === c.provider && p.model === c.model
    && p.inputTokens === c.inputTokens && p.outputTokens === c.outputTokens
    && p.cachedTokens === c.cachedTokens && (p.cacheWriteTokens ?? 0) === (c.cacheWriteTokens ?? 0)
    && withinLegacyMatchWindow(p.at, c.at);
}

/** Pairs forced in every complete pairing of proxies to clients (or mutually unique when incomplete). */
function forcedFallbackPairs(
  proxies: readonly { row: IdentityRow; event: ActivityEvent }[],
  clients: readonly { row: IdentityRow; event: ActivityEvent }[],
): [string, string][] {
  const n = proxies.length;
  const adj = proxies.map((p) => clients.flatMap((c, j) => (canPairFallback(p.event, c.event) ? [j] : [])));
  const matchC = new Array<number>(clients.length).fill(-1);
  const augment = (i: number, seen: boolean[]): boolean => {
    for (const j of adj[i]!) {
      if (seen[j]) continue;
      seen[j] = true;
      if (matchC[j] === -1 || augment(matchC[j]!, seen)) { matchC[j] = i; return true; }
    }
    return false;
  };
  let matched = 0;
  for (let i = 0; i < n; i++) if (augment(i, new Array<boolean>(clients.length).fill(false))) matched++;
  if (n !== clients.length || matched !== n) {
    return proxies.flatMap((p, i) => {
      if (adj[i]!.length !== 1) return [];
      const j = adj[i]![0]!;
      return adj.filter((cs) => cs.includes(j)).length === 1 ? [[clients[j]!.row.key, p.row.key] as [string, string]] : [];
    });
  }
  const matchP = new Array<number>(n).fill(-1);
  for (let j = 0; j < n; j++) matchP[matchC[j]!] = j;
  // In the residual graph (unmatched P->C, matched C->P), edge (i, matchP[i]) is forced iff matchP[i] is unreachable from i.
  const canReach = (start: number, target: number): boolean => {
    const visited = new Array<boolean>(n).fill(false);
    const stack = [start];
    visited[start] = true;
    while (stack.length) {
      const i = stack.pop()!;
      for (const j of adj[i]!) {
        if (j === matchP[i]) continue;
        if (j === target) return true;
        const next = matchC[j]!;
        if (!visited[next]) { visited[next] = true; stack.push(next); }
      }
    }
    return false;
  };
  const forced: [string, string][] = [];
  for (let i = 0; i < n; i++) {
    const j = matchP[i]!;
    if (!canReach(i, j)) forced.push([clients[j]!.row.key, proxies[i]!.row.key]);
  }
  return forced;
}

/** Pairs matched client-log and proxy identities on one row ID: exact upstream IDs first, then forced fallback pairs. */
function resolveRowPairs(rows: readonly IdentityRow[]): Map<string, string> {
  const partners = new Map<string, string>();
  const proxies = rows.filter((r) => r.source === 'proxy');
  const clients = rows.filter((r) => r.source === 'client-log');
  const pairedProxies = new Set<string>();
  const pairedClients = new Set<string>();

  const byUpstream = (list: readonly IdentityRow[]) => {
    const map = new Map<string, IdentityRow[]>();
    for (const row of list) {
      if (!row.upstream_id) continue;
      const key = JSON.stringify([row.provider, row.upstream_id]);
      const bucket = map.get(key) ?? [];
      bucket.push(row);
      map.set(key, bucket);
    }
    return map;
  };
  const clientsByUpstream = byUpstream(clients);
  for (const [key, ps] of byUpstream(proxies)) {
    const cs = clientsByUpstream.get(key);
    if (ps.length !== 1 || cs?.length !== 1) continue;
    partners.set(cs[0]!.key, ps[0]!.key);
    pairedProxies.add(ps[0]!.key);
    pairedClients.add(cs[0]!.key);
  }

  const freeProxies = proxies.filter((p) => !pairedProxies.has(p.key)).map((row) => ({ row, event: identityEvent(row) }));
  const freeClients = clients.filter((c) => !pairedClients.has(c.key)).map((row) => ({ row, event: identityEvent(row) }));
  for (const [clientKey, proxyKey] of forcedFallbackPairs(freeProxies, freeClients)) partners.set(clientKey, proxyKey);
  return partners;
}

function expiredUsage(s: Statements, rootOf: ReadonlyMap<string, string>): SessionSetReport['expired'] {
  const sessions = new Set<string>();
  const matchedLogs: IdentityRow[] = [];
  const counted: IdentityRow[] = [];
  const rowInfo = new Map<number, { retainedKey: string | null; partners: Map<string, string> }>();
  const infoFor = (rowId: number) => {
    let info = rowInfo.get(rowId);
    if (!info) {
      const proxy = s.retainedProxy.get(rowId) as IdentityRow | undefined;
      info = { retainedKey: proxy?.key ?? null, partners: resolveRowPairs(s.matchedByRow.all(rowId) as IdentityRow[]) };
      rowInfo.set(rowId, info);
    }
    return info;
  };
  const ranges = new Map([...rootOf.keys()].map((id) => { const r = fallbackSessionRange(id); return [r[0], r] as const; }));
  for (const [lo, hi] of ranges.values()) {
    for (const row of s.expired.all(lo, hi) as IdentityRow[]) {
      const session = (JSON.parse(row.event) as { sessionId?: string | null }).sessionId ?? null;
      if (!session || !inSet(rootOf, session)) continue;
      if (row.source === 'client-log' && row.matched === 1) {
        const { retainedKey, partners } = infoFor(row.row_id);
        if (retainedKey && partners.get(row.key) === retainedKey) continue;
        sessions.add(session);
        matchedLogs.push(row);
      } else {
        sessions.add(session);
        counted.push(row);
      }
    }
  }
  const countedKeys = new Set(counted.map((row) => row.key));
  const rows = [...counted, ...matchedLogs.filter((row) => {
    const partner = infoFor(row.row_id).partners.get(row.key);
    return !partner || !countedKeys.has(partner);
  })];
  return { requests: rows.length, costUsd: rows.reduce((sum, row) => sum + countedUsage(row).costUsd, 0), sessions: [...sessions].sort() };
}

/** Per account and bucket, the set's cost on that model ÷ the binding window's implied $ per 100%. */
export function quotaShares(summaries: readonly QuotaWindowSummary[], spend: Map<string, { authIndex: string | null; provider: string; model: string; costUsd: number }>): NonNullable<SessionSetReport['quota']> {
  const shares = new Map<string, QuotaShare>();
  const unestimatedCostUsd = { fiveHour: 0, weekly: 0 };
  for (const { authIndex, provider, model, costUsd } of spend.values()) {
    for (const bucket of ['fiveHour', 'weekly'] as const) {
      const window = authIndex === null ? undefined : summaries
        .filter((w) => w.authIndex === authIndex && w.provider === provider && w.bucket === bucket && w.estimate.usdPerFull > 0 && windowAppliesToModel(provider, w.windowKey, model))
        .sort((a, b) => windowPriority(provider, b.windowKey, model) - windowPriority(provider, a.windowKey, model))[0];
      if (!window) { unestimatedCostUsd[bucket] += costUsd; continue; }
      const key = JSON.stringify([window.authIndex, window.windowKey]);
      const share = shares.get(key) ?? { authIndex: window.authIndex, provider, windowKey: window.windowKey, bucket, costUsd: 0, usdPerFull: window.estimate.usdPerFull, percent: 0 };
      share.costUsd += costUsd;
      share.percent = share.costUsd / share.usdPerFull * 100;
      shares.set(key, share);
    }
  }
  return { shares: [...shares.values()].sort((a, b) => b.percent - a.percent), unestimatedCostUsd };
}

const emptySessionCounts = (): SessionCounts => ({ ...emptyCounts(), uncachedInputTokens: 0, promptTokens: 0 });
function addSessionCounts(into: SessionCounts, c: SessionCounts): void {
  addCounts(into, c);
  into.uncachedInputTokens += c.uncachedInputTokens;
  into.promptTokens += c.promptTokens;
}

/** Usage of the queried sessions and all their descendants, from retained requests; null for malformed input. See SessionSetReport. */
export function sessionSetReport(db: Db, raw: unknown, now: number, quota?: QuotaContext): SessionSetReport | null {
  const q = normalizeSessionSetQuery(raw);
  if (!q) return null;
  const s = statementsFor(db);
  const { rootOf, rootsWithDescendants } = closure(s, q.sessions);
  const sessions = new Map<string, SessionUsage>();
  const byModel = new Map<string, ModelUsage>();
  const spend = new Map<string, { authIndex: string | null; provider: string; model: string; costUsd: number }>();
  const total = emptySessionCounts();
  for (const row of s.rows.all(JSON.stringify([...rootOf.keys()])) as { event: string; cost: string | null; uncached: string | null }[]) {
    const e = JSON.parse(row.event) as ActivityEvent;
    const cost = ledgerNumber(row.cost), uncached = ledgerNumber(row.uncached);
    const accounted = accountedUsage({ ...e, ...(cost === null ? {} : { costUsd: cost }), ...(uncached === null ? {} : { uncachedCostUsd: uncached }) });
    // Per request: the input meaning depends on the request's provider, and a session or model row can span providers.
    const counts: SessionCounts = { ...accounted, uncachedInputTokens: uncachedInputTokens(e.provider, accounted), promptTokens: promptTokens(e.provider, accounted) };
    const id = e.sessionId!;
    const session = sessions.get(id) ?? { sessionId: id, root: rootOf.get(id)!, parentSessionId: e.parentSessionId ?? null, firstAt: e.at, lastAt: e.at, counts: emptySessionCounts() };
    sessions.set(id, session);
    addSessionCounts(session.counts, counts);
    session.parentSessionId ??= e.parentSessionId ?? null;
    if (e.at < session.firstAt) session.firstAt = e.at;
    if (e.at > session.lastAt) session.lastAt = e.at;
    addSessionCounts(total, counts);
    const model = e.effectiveModel ?? e.model;
    const modelKey = JSON.stringify([e.provider, model, e.reasoningEffort ?? null]);
    const m = byModel.get(modelKey) ?? { provider: e.provider, model, effort: e.reasoningEffort ?? null, counts: emptySessionCounts() };
    byModel.set(modelKey, m);
    addSessionCounts(m.counts, counts);
    const spendKey = JSON.stringify([e.authIndex, e.provider, model]);
    const sp = spend.get(spendKey) ?? { authIndex: e.authIndex, provider: e.provider, model, costUsd: 0 };
    sp.costUsd += counts.costUsd;
    spend.set(spendKey, sp);
  }
  const expired = expiredUsage(s, rootOf);
  const roots = q.sessions.map((id) => ({
    sessionId: id,
    found: sessions.has(id) || rootsWithDescendants.has(id)
      || expired.sessions.some((x) => x === id || x.startsWith(`${id}${AGENT_INFIX}`)),
    descendants: [...sessions.values()].filter((x) => x.root === id && x.sessionId !== id).length,
  }));
  const status: SessionSetStatus = roots.some((r) => !r.found) ? 'unknown' : expired.requests > 0 ? 'expired' : 'complete';
  const complete = status === 'complete';
  const summaries = complete && quota && quota.samples.length > 0 && quota.credentials.length > 0 ? estimateQuotaWindows(db, quota) : [];
  const order = (x: SessionUsage) => (x.sessionId === x.root ? 0 : 1);
  return {
    status,
    asOf: new Date(now).toISOString(),
    retainedFrom: oldestRetainedDay(db),
    roots,
    sessions: [...sessions.values()].sort((a, b) => order(a) - order(b) || a.firstAt.localeCompare(b.firstAt)),
    expired,
    total: complete ? total : null,
    byModel: complete ? [...byModel.values()].sort((a, b) => b.counts.costUsd - a.counts.costUsd) : null,
    quota: complete ? quotaShares(summaries, spend) : null,
  };
}
