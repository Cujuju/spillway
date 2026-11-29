import { addCounts, emptyCounts } from '@shared/activityCounts';
import { windowAppliesToModel, windowPriority, type QuotaWindowSummary } from '@shared/quotaValue';
import { normalizeSessionSetQuery, type ModelUsage, type QuotaShare, type SessionSetReport, type SessionSetStatus, type SessionUsage } from '@shared/sessionUsage';
import type { ActivityCounts, ActivityEvent } from '@shared/types';
import { PARENT_SESSION_SQL, IDENTITY_BY_ROW_INDEX, type Db } from './activityDb';
import { RETAINED_IDENTITY_MATCH } from './activityTransfer';
import { connectionStatements } from './connectionStatements';
import { estimateQuotaWindows, type QuotaContext } from './quotaValue';
import { accountedUsage, countedUsage, identityKeySql, type IdentityRow } from './usageLedger';
import { fallbackSessionRange, USAGE_MATCH_TOLERANCE_MS } from './usageMerge';

const MS_PER_SECOND = 1000;
const SESSION_SQL = `json_extract(event, '$.sessionId')`;
/** The `:agent:` identity form names a subagent of the session before it (docs/desktop-api.md in the fork). */
const AGENT_INFIX = ':agent:';
/** The byte after ':' bounds a prefix range: every `<session>:agent:…` sorts in [`<session>:agent:`, `<session>:agent;`). */
const agentRange = (session: string): [string, string] => [`${session}${AGENT_INFIX}`, `${session}:agent;`];

/** Each searches an index: requests_by_conversation and requests_trace_session lead with the session, requests_by_parent with the parent, usage_identity_session with fallback_key. */
export const SESSION_USAGE_SQL = {
  rows: `SELECT requests.event, i.event -> '$.costUsd' AS cost, i.event -> '$.uncachedCostUsd' AS uncached
    FROM requests LEFT JOIN usage_identities AS i INDEXED BY ${IDENTITY_BY_ROW_INDEX} ON i.row_id = requests.id AND i.key = ${identityKeySql('requests.event')}
    WHERE ${SESSION_SQL.replace('event', 'requests.event')} IN (SELECT value FROM json_each(?))`,
  children: `SELECT DISTINCT ${SESSION_SQL} AS id FROM requests WHERE ${PARENT_SESSION_SQL} IN (SELECT value FROM json_each(?))`,
  agents: `SELECT DISTINCT ${SESSION_SQL} AS id FROM requests WHERE ${SESSION_SQL} >= ? AND ${SESSION_SQL} < ?`,
  // A matched client log requires its proxy twin to still own the request row.
  expired: `SELECT u.* FROM usage_identities AS u WHERE u.fallback_key >= ? AND u.fallback_key < ?
    AND CASE WHEN u.source = 'client-log' AND u.matched = 1
      THEN NOT EXISTS (SELECT 1 FROM usage_identities AS p INDEXED BY ${IDENTITY_BY_ROW_INDEX}
        JOIN requests AS r ON r.id = p.row_id
        WHERE p.row_id = u.row_id AND p.source = 'proxy' AND p.matched = 1
          AND p.provider IS u.provider
          AND CASE WHEN p.upstream_id IS NOT NULL AND u.upstream_id IS NOT NULL THEN p.upstream_id = u.upstream_id
            ELSE json_extract(p.event, '$.inputTokens') IS json_extract(u.event, '$.inputTokens')
              AND json_extract(p.event, '$.outputTokens') IS json_extract(u.event, '$.outputTokens')
              AND json_extract(p.event, '$.cachedTokens') IS json_extract(u.event, '$.cachedTokens')
              AND json_extract(p.event, '$.cacheWriteTokens') IS json_extract(u.event, '$.cacheWriteTokens')
              AND abs(unixepoch(p.at, 'subsec') - unixepoch(u.at, 'subsec')) <= ${USAGE_MATCH_TOLERANCE_MS / MS_PER_SECOND}
          END
          AND ${RETAINED_IDENTITY_MATCH.replaceAll('u.', 'p.')})
      ELSE NOT EXISTS (SELECT 1 FROM requests AS r WHERE ${RETAINED_IDENTITY_MATCH})
    END`,
  oldest: 'SELECT min(day) AS day FROM requests',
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

function expiredUsage(s: Statements, rootOf: ReadonlyMap<string, string>): SessionSetReport['expired'] {
  const sessions = new Set<string>();
  const matchedLogs = new Map<number, IdentityRow>();
  const counted: IdentityRow[] = [];
  const ranges = new Map([...rootOf.keys()].map((id) => { const r = fallbackSessionRange(id); return [r[0], r] as const; }));
  for (const [lo, hi] of ranges.values()) {
    for (const row of s.expired.all(lo, hi) as IdentityRow[]) {
      const session = (JSON.parse(row.event) as { sessionId?: string | null }).sessionId ?? null;
      if (!session || !inSet(rootOf, session)) continue;
      sessions.add(session);
      if (row.source === 'client-log' && row.matched === 1) matchedLogs.set(row.row_id, row);
      else counted.push(row);
    }
  }
  for (const row of counted) if (row.matched === 1) matchedLogs.delete(row.row_id);
  const rows = [...counted, ...matchedLogs.values()];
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

/** Usage of the queried sessions and all their descendants, from retained requests; null for malformed input. See SessionSetReport. */
export function sessionSetReport(db: Db, raw: unknown, now: number, quota?: QuotaContext): SessionSetReport | null {
  const q = normalizeSessionSetQuery(raw);
  if (!q) return null;
  const s = statementsFor(db);
  const { rootOf, rootsWithDescendants } = closure(s, q.sessions);
  const sessions = new Map<string, SessionUsage>();
  const byModel = new Map<string, ModelUsage>();
  const spend = new Map<string, { authIndex: string | null; provider: string; model: string; costUsd: number }>();
  const total = emptyCounts();
  for (const row of s.rows.all(JSON.stringify([...rootOf.keys()])) as { event: string; cost: string | null; uncached: string | null }[]) {
    const e = JSON.parse(row.event) as ActivityEvent;
    const cost = ledgerNumber(row.cost), uncached = ledgerNumber(row.uncached);
    const counts: ActivityCounts = accountedUsage({ ...e, ...(cost === null ? {} : { costUsd: cost }), ...(uncached === null ? {} : { uncachedCostUsd: uncached }) });
    const id = e.sessionId!;
    const session = sessions.get(id) ?? { sessionId: id, root: rootOf.get(id)!, parentSessionId: e.parentSessionId ?? null, firstAt: e.at, lastAt: e.at, counts: emptyCounts() };
    sessions.set(id, session);
    addCounts(session.counts, counts);
    session.parentSessionId ??= e.parentSessionId ?? null;
    if (e.at < session.firstAt) session.firstAt = e.at;
    if (e.at > session.lastAt) session.lastAt = e.at;
    addCounts(total, counts);
    const model = e.effectiveModel ?? e.model;
    const modelKey = JSON.stringify([e.provider, model, e.reasoningEffort ?? null]);
    const m = byModel.get(modelKey) ?? { provider: e.provider, model, effort: e.reasoningEffort ?? null, counts: emptyCounts() };
    byModel.set(modelKey, m);
    addCounts(m.counts, counts);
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
    retainedFrom: (s.oldest.get() as { day: string | null }).day,
    roots,
    sessions: [...sessions.values()].sort((a, b) => order(a) - order(b) || a.firstAt.localeCompare(b.firstAt)),
    expired,
    total: complete ? total : null,
    byModel: complete ? [...byModel.values()].sort((a, b) => b.counts.costUsd - a.counts.costUsd) : null,
    quota: complete ? quotaShares(summaries, spend) : null,
  };
}
