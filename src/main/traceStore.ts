import { sessionKind } from '@shared/types';
import type { Db } from './activityDb';
import type Database from 'better-sqlite3-multiple-ciphers';
import { normalizeTransport } from '@shared/activityTransport';
import { billingTier, priceTableSnapshot, tokenCost } from '@shared/modelPrices';
import { normalizeOutputTiming } from '@shared/outputTiming';
import { TRACE_ATTEMPT_PAGE_SIZE, TRACE_MAX_DAYS, TRACE_PAGE_SIZE, TRACE_SCAN_LIMIT, traceNodeId, type TraceAttempt, type TraceAttemptPage, type TraceAttemptQuery, type TraceCoverage, type TracePage, type TraceQuery, type TraceRange } from '@shared/sessionTrace';
import { traceNodes } from './traceGraph';
import { archiveTextMatch } from './archiveStore';

const REQUEST_IDENTITY = `CASE WHEN json_extract(event,'$.source')='client-log' THEN 'client-log:'||json_extract(event,'$.requestId') ELSE 'proxy:'||json_extract(event,'$.requestId')||':'||coalesce(json_extract(event,'$.authIndex'),'')||':'||json_extract(event,'$.at') END`;
const ARCHIVE_IDENTITY = `CASE WHEN json_valid(identity) AND json_array_length(identity)=3 THEN 'proxy:'||json_extract(identity,'$[0]')||':'||coalesce(json_extract(identity,'$[2]'),'')||':'||json_extract(identity,'$[1]') ELSE 'archive:'||identity END`;
const ARCHIVE_DETAIL = "CASE WHEN json_valid(detail) THEN detail ELSE '{}' END";
export const TRACE_SCHEMA = `
CREATE INDEX IF NOT EXISTS requests_trace_identity ON requests (${REQUEST_IDENTITY});
CREATE INDEX IF NOT EXISTS requests_trace_time ON requests (json_extract(event,'$.at'), ${REQUEST_IDENTITY});
CREATE INDEX IF NOT EXISTS requests_trace_session ON requests (json_extract(event,'$.sessionId'), json_extract(event,'$.at'), ${REQUEST_IDENTITY});
CREATE INDEX IF NOT EXISTS archive_attempt_time ON archive_attempts (json_extract(${ARCHIVE_DETAIL},'$.at'), ${ARCHIVE_IDENTITY});
CREATE INDEX IF NOT EXISTS archive_attempt_session ON archive_attempts (json_extract(${ARCHIVE_DETAIL},'$.provenance.sessionId'), json_extract(${ARCHIVE_DETAIL},'$.at'), ${ARCHIVE_IDENTITY});
`;
type Raw = { id: string; at: string; origin: 'activity' | 'archive'; event: string; accounting: string | null;
  trace_id: string | null; capture_state: TraceAttempt['captureState'] | null; capture_reason: string | null; path: string | null; identity: string | null };
const DAY = 86_400_000;
/** A local-day range that crosses the end of daylight saving time is this much longer than its days. */
const DST_SHIFT = 3_600_000;
const TEXT_FIELDS = ['turnKey', 'source', 'sessionId', 'parentSessionId', 'sessionKind', 'model', 'effectiveModel', 'reasoningEffort', 'tier', 'provider', 'client', 'downstreamTransport', 'upstreamTransport', 'transportFallbackReason'];
function metadata(column: string, origin: 'activity' | 'archive' | 'provenance'): string {
  const archive = origin === 'archive';
  const strings = (fields: string[]) => fields.flatMap((k) => [`'${k}'`, `CASE WHEN json_type(${column},'$.${k}')='text' THEN substr(json_extract(${column},'$.${k}'),1,513) END`]);
  const numbers = (fields: string[]) => fields.flatMap((k) => [`'${k}'`, `CASE ${k === 'cacheWriteTokens' ? `WHEN json_type(${column},'$.${k}') IS NULL OR json_type(${column},'$.${k}')='null' THEN 0 ` : ''}WHEN json_type(${column},'$.${k}') IN ('integer','real') THEN json_extract(${column},'$.${k}') END`]);
  const values = [...strings(archive ? ['at', 'requestId', 'selectionId'] : [...TEXT_FIELDS, 'at', 'requestId', 'selectionId', 'authIndex', 'movedFrom']),
    ...numbers(archive ? [] : ['statusCode', 'latencyMs', 'ttftMs', 'inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens', 'cacheWrite1hTokens', 'cacheWriteLongTokens'])];
  const boolean = (k: string) => `json(CASE json_type(${column},'$.${k}') WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE 'null' END)`;
  if (archive) values.push("'provenance'", metadata(`${column} -> '$.provenance'`, 'provenance'));
  else values.push("'failed'", boolean('failed'), "'stream'", boolean('stream'), "'outputTiming'", `json_extract(${column},'$.outputTiming')`);
  return `json_object(${values.join(',')})`;
}
// Budget 20 MiB per source per 5,000 rows. Keep SQL projection for larger records and SQLite's embedded-NUL text semantics.
const COMPACT_METADATA_BYTES = 4 * 1024;
function compact(column: string, projected: string, condition = '1') {
  return `CASE WHEN octet_length(${column}) <= ${COMPACT_METADATA_BYTES} AND instr(${column},'\\u0000')=0 AND ${condition} THEN ${column} ELSE ${projected} END`;
}
const PROJECTED_REQUEST = metadata('event', 'activity');
const PROJECTED_ARCHIVE = metadata(ARCHIVE_DETAIL, 'archive');
const LOCAL_REQUEST = compact('event', PROJECTED_REQUEST, "json_type(event,'$.cacheWriteTokens') IS NOT 'null'");
const LOCAL_ARCHIVE = compact(ARCHIVE_DETAIL, PROJECTED_ARCHIVE);
const scans = new WeakMap<Db, Partial<Record<Raw['origin'], Database.Statement>>>();
const MAX_TEXT_POINTS = 512;
const text = (v: unknown): string | null => typeof v === 'string' && v.length > 0 &&
  (v.length <= MAX_TEXT_POINTS || Array.from(v).length <= MAX_TEXT_POINTS) ? v : null;
const number = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const date = (v: unknown): v is string => typeof v === 'string' && v.length <= 32 && Number.isFinite(Date.parse(v));
function object(raw: string | null): Record<string, unknown> {
  try { const v: unknown = JSON.parse(raw ?? '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}; }
  catch { return {}; }
}
function observation(r: Raw): TraceAttempt | null {
  const e = object(r.event);
  const requestId = text(e.requestId);
  if (!requestId || !date(e.at) || e.at !== r.at) return null;
  let p = e, usage = e, authIndex = text(e.authIndex);
  const ledger = object(r.accounting);
  if (r.origin === 'archive') {
    const provenance = e.provenance;
    p = provenance && typeof provenance === 'object' && !Array.isArray(provenance) ? provenance as Record<string, unknown> : {};
    // Only the supported proxy provenance shape can assert session/parent/transport observations.
    if (p.source !== 'proxy') p = {};
    try {
      const identity: unknown = JSON.parse(r.identity ?? 'null');
      if (!Array.isArray(identity) || identity.length !== 3 || identity[0] !== e.requestId || identity[1] !== e.at || !(identity[2] === null || text(identity[2]))) return null;
      authIndex = text(identity[2]);
    } catch { return null; }
    // Usage comes only from the ledger row with this exact attempt identity; legacy rows lack cache writes.
    usage = { ...ledger, cacheWriteTokens: ledger.cacheWriteTokens ?? 0 };
  }
  const source = r.origin === 'archive' || e.source !== 'client-log' ? 'proxy' : 'client-log';
  const inputTokens = number(usage.inputTokens), outputTokens = number(usage.outputTokens);
  const cachedTokens = number(usage.cachedTokens), cacheWriteTokens = number(usage.cacheWriteTokens === undefined ? 0 : usage.cacheWriteTokens);
  const tokens = inputTokens !== null && outputTokens !== null && cachedTokens !== null && cacheWriteTokens !== null
    ? { inputTokens, outputTokens, cachedTokens, cacheWriteTokens,
      cacheWrite1hTokens: number(usage.cacheWrite1hTokens), cacheWriteLongTokens: number(usage.cacheWriteLongTokens),
      tier: billingTier(usage.tier) } : null;
  // Token conventions need the provider; legacy archive links take it from their exact ledger row.
  const model = text(p.model), effectiveModel = text(p.effectiveModel), provider = text(p.provider) ?? (r.origin === 'archive' ? text(ledger.provider) : null);
  const recordedCost = number(ledger.costUsd);
  const price = tokens ? tokenCost(provider ?? '', effectiveModel ?? model ?? '', r.at, tokens) : null;
  // The ledger also stores zero for unpriced models; that zero is not a known price.
  const priceKnown = price ?? tokenCost(provider ?? '', effectiveModel ?? model ?? '', r.at, { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 });
  const costUsd = recordedCost !== null && (recordedCost > 0 || priceKnown) ? recordedCost : price?.usd ?? null;
  const outputTiming = normalizeOutputTiming(p.outputTiming);
  return { id: r.id, at: new Date(r.at).toISOString(), requestId, selectionId: text(e.selectionId),
    traceId: text(r.trace_id), origin: r.origin, source, sessionId: text(p.sessionId), parentSessionId: text(p.parentSessionId),
    sessionKind: sessionKind(p.sessionKind),
    model, effectiveModel, reasoningEffort: text(p.reasoningEffort), provider, client: text(p.client),
    authIndex, movedFrom: r.origin === 'activity' ? text(e.movedFrom) : null,
    stream: typeof p.stream === 'boolean' ? p.stream : null, failed: typeof p.failed === 'boolean' ? p.failed : null, statusCode: number(p.statusCode),
    latencyMs: number(p.latencyMs), ttftMs: number(p.ttftMs),
    ...(outputTiming ? { outputTiming } : {}),
    tokens, costUsd, ...normalizeTransport(p), captureState: r.capture_state ?? 'unknown', captureReason: r.capture_reason ?? '',
    compactionEndpoint: /(?:^|\/)responses\/compact\/?$/.test(r.path ?? '') };
}
function range(q: TraceRange, now = Date.now()): Required<TraceRange> {
  if (q.from !== undefined && !date(q.from) || q.to !== undefined && !date(q.to)) throw new Error('Invalid trace date range');
  const to = new Date(q.to ?? now).toISOString();
  const from = new Date(q.from ?? Date.parse(to) - 7 * DAY).toISOString();
  if (from > to || Date.parse(to) - Date.parse(from) > TRACE_MAX_DAYS * DAY + DST_SHIFT) throw new Error(`Trace range must be at most ${TRACE_MAX_DAYS} days`);
  return { from, to, source: q.source === 'all' ? 'all' : 'proxy' };
}
function nodeFilter(nodeId: string | undefined, origin: 'activity' | 'archive'): { sql: string; args: string[] } | null {
  if (!nodeId) return null;
  if (typeof nodeId !== 'string' || nodeId.length > 2_000) throw new Error('Invalid trace node');
  const prefix = origin === 'activity' ? '' : 'provenance.';
  const column = origin === 'activity' ? 'event' : ARCHIVE_DETAIL;
  const session = `json_extract(${column},'$.${prefix}sessionId')`;
  const normalized = `CASE WHEN json_type(${column},'$.${prefix}sessionId')='text' AND length(${session}) BETWEEN 1 AND 512 ${origin === 'archive' ? `AND json_extract(${ARCHIVE_DETAIL},'$.provenance.source')='proxy'` : ''} THEN ${session} END`;
  if (nodeId.startsWith('session:')) return { sql: `${session}=? AND (${normalized}) IS NOT NULL`, args: [nodeId.slice(8)] };
  if (nodeId.startsWith('trace:')) return { sql: `${origin === 'activity' ? "json_extract(event,'$.traceId')" : 'trace_id'}=? AND (${normalized}) IS NULL`, args: [nodeId.slice(6)] };
  if (nodeId.startsWith('attempt:')) return { sql: `${origin === 'activity' ? REQUEST_IDENTITY : ARCHIVE_IDENTITY}=?`, args: [nodeId.slice(8)] };
  throw new Error('Invalid trace node');
}
type Cursor = { range: Required<TraceRange>; key: string; after: [number | string, string] };
function cursor(raw: unknown): Cursor | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > 16_384) throw new Error('Invalid trace cursor');
  try {
    const c = JSON.parse(raw) as Cursor;
    if (!c || typeof c.key !== 'string' || !c.range || !date(c.range.from) || !date(c.range.to) || !Array.isArray(c.after) || c.after.length !== 2 || typeof c.after[1] !== 'string' || !(typeof c.after[0] === 'string' || typeof c.after[0] === 'number' && Number.isFinite(c.after[0]))) throw new Error();
    return c;
  } catch { throw new Error('Invalid trace cursor'); }
}

/** Queries run only on the Activity worker's keyed connection. No bodies, file imports, or new recording path. */
export class TraceStore {
  constructor(private db: Db) {}
  private local = false;
  /** Only the local read worker has neither same-connection writes nor merged TEMP views. */
  static localReader(connection: () => Db) {
    let reader: TraceStore | undefined;
    return (q: TraceQuery) => {
      const db = connection();
      if (!db.readonly || db.inTransaction) return new TraceStore(db).query(q);
      if (reader?.db !== db) {
        reader = new TraceStore(db);
        reader.local = true;
      }
      return reader.query(q);
    };
  }
  private last?: { bounds: Required<TraceRange>; version: number; prices: string; nodes: ReturnType<typeof traceNodes>; coverage: TraceCoverage };

  private unchanged(prev: Required<TraceRange>, next: Required<TraceRange>): boolean {
    if (prev.from !== next.from || prev.source !== next.source || prev.to > next.to) return false;
    if (prev.to === next.to) return true;
    // A preset advances even without writes. Check both time indexes for previously future-dated rows.
    const entered = (table: string, column: string) => {
      const at = `json_extract(${column},'$.at')`;
      return this.db.prepare(`SELECT 1 FROM ${table} WHERE ${at}>? AND ${at}<=? LIMIT 1`).get(prev.to, next.to);
    };
    return !entered('requests', 'event') && !entered('archive_attempts', ARCHIVE_DETAIL);
  }
  private read(q: TraceQuery, bounds: Required<TraceRange>, limit: number, after?: [number | string, string]): Raw[] {
    const select = (origin: 'activity' | 'archive') => {
      const activity = origin === 'activity', col = activity ? 'event' : ARCHIVE_DETAIL;
      const id = activity ? REQUEST_IDENTITY : ARCHIVE_IDENTITY;
      const clauses = [`json_extract(${col},'$.at')>=?`, `json_extract(${col},'$.at')<=?`];
      const args: (string | number)[] = [bounds.from, bounds.to];
      // Unary + keeps the planner on requests_trace_time: requests_by_source matches nearly every row and then sorts them all.
      if (activity && bounds.source === 'proxy') clauses.push(`${q.nodeId ? '' : '+'}coalesce(json_extract(event,'$.source'),'proxy')='proxy'`);
      const node = nodeFilter(q.nodeId, origin);
      if (node) { clauses.push(node.sql); args.push(...node.args); }
      if (after) { clauses.push(`(json_extract(${col},'$.at'),${id})<(?,?)`); args.push(...after); }
      if (!activity) clauses.push(`NOT EXISTS (SELECT 1 FROM requests WHERE ${REQUEST_IDENTITY}=(${ARCHIVE_IDENTITY.replaceAll('identity', 'aa.identity')}))`);
      const capture = this.local
        ? `a.state AS capture_state,a.reason AS capture_reason,a.path FROM requests LEFT JOIN archive_entries a ON a.trace_id=json_extract(event,'$.traceId')`
        : `(SELECT state FROM archive_entries a WHERE a.trace_id=json_extract(event,'$.traceId')) AS capture_state,
            (SELECT reason FROM archive_entries a WHERE a.trace_id=json_extract(event,'$.traceId')) AS capture_reason,
            (SELECT path FROM archive_entries a WHERE a.trace_id=json_extract(event,'$.traceId')) AS path FROM requests`;
      const rows = activity
        ? `SELECT substr(${id},1,2049) AS id,substr(json_extract(event,'$.at'),1,513) AS at,'activity' AS origin,${this.local ? LOCAL_REQUEST : PROJECTED_REQUEST} AS event,
            (SELECT u.event FROM usage_identities u WHERE u.key=(${id.replaceAll('event', 'requests.event')})) AS accounting,
            json_extract(event,'$.traceId') AS trace_id,NULL AS identity,${capture}`
        : `SELECT substr(${id},1,2049) AS id,substr(json_extract(${ARCHIVE_DETAIL},'$.at'),1,513) AS at,'archive' AS origin,${this.local ? LOCAL_ARCHIVE : PROJECTED_ARCHIVE} AS event,
            (SELECT json_set(u.event,'$.provider',u.provider) FROM usage_identities u WHERE u.key=(${ARCHIVE_IDENTITY.replaceAll('identity', 'aa.identity')})) AS accounting,trace_id,substr(identity,1,8193) AS identity,
            (SELECT state FROM archive_entries a WHERE a.trace_id=aa.trace_id) AS capture_state,
            (SELECT reason FROM archive_entries a WHERE a.trace_id=aa.trace_id) AS capture_reason,
            (SELECT path FROM archive_entries a WHERE a.trace_id=aa.trace_id) AS path FROM archive_attempts aa`;
      const sql = `${rows} WHERE ${clauses.join(' AND ')} ORDER BY json_extract(${col},'$.at') DESC,${id} DESC LIMIT ?`;
      if (!this.local) return this.db.prepare(sql).all(...args, limit) as Raw[];
      // Only the last parameterized scan per source. Filters and cursor values never enter the SQL.
      const pair = scans.get(this.db) ?? {};
      if (pair[origin]?.source !== sql) {
        pair[origin] = this.db.prepare(sql);
        scans.set(this.db, pair);
      }
      return pair[origin]!.all(...args, limit) as Raw[];
    };
    return [...select('activity'), ...select('archive')].sort((a, b) => a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0).slice(0, limit);
  }
  /** Nodes with an observed exchange whose recorded request or response text matches; the archive's full-text search, limited to these observations. */
  private recordedTextNodes(text: unknown, observations: (TraceAttempt | null)[]): Set<string> {
    const match = archiveTextMatch(text);
    const traced = observations.filter((a): a is TraceAttempt & { traceId: string } => !!a?.traceId);
    if (!match || !traced.length) return new Set();
    const ids = JSON.stringify([...new Set(traced.map((a) => a.traceId))]);
    const hits = new Set((this.db.prepare(`SELECT trace_id FROM archive_entries WHERE trace_id IN (SELECT value FROM json_each(?)) AND ${match.sql}`)
      .all(ids, ...match.args) as { trace_id: string }[]).map((r) => r.trace_id));
    return new Set(traced.filter((a) => hits.has(a.traceId)).map(traceNodeId));
  }
  query(q: TraceQuery = {}): TracePage {
    for (const [v, max] of [[q.parentSessionId, 512], [q.text, 256]] as const) if (v !== undefined && (typeof v !== 'string' || v.length > max)) throw new Error('Invalid trace filter');
    const c = cursor(q.before), bounds = range({ from: q.from ?? c?.range.from, to: q.to ?? c?.range.to, source: q.source ?? c?.range.source });
    const sort = q.sort === 'failed' || q.sort === 'recent' ? q.sort : 'cost';
    const key = JSON.stringify([bounds, sort, q.nodeId ?? '', q.parentSessionId ?? '', q.text ?? '']);
    if (c && (c.key !== key || (sort === 'recent' ? !date(c.after[0]) : typeof c.after[0] !== 'number'))) throw new Error('Trace cursor does not match query');
    const { nodes: matches, coverage } = this.matching(q, bounds);
    const score = (n: ReturnType<typeof traceNodes>[number]): number | string => sort === 'recent' ? n.lastAt : sort === 'failed' ? n.metrics.failed : n.metrics.costUsd ?? -1;
    const nodes = matches.filter((n) => !c || score(n) < c.after[0] || score(n) === c.after[0] && n.id < c.after[1])
      .sort((a, b) => score(a) < score(b) ? 1 : score(a) > score(b) ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    const page = nodes.slice(0, TRACE_PAGE_SIZE), last = page.at(-1), more = nodes.length > TRACE_PAGE_SIZE;
    return { nodes: page, total: matches.length, more, next: more && last ? JSON.stringify({ range: bounds, key, after: [score(last), last.id] }) : null, coverage };
  }
  private matching(q: TraceQuery, bounds: Required<TraceRange>) {
    const reusable = this.local && !q.nodeId && !q.text && !q.parentSessionId;
    // Pin the version and both time indexes to the same WAL snapshot as the scan.
    const result = this.db.transaction(() => {
      const version = reusable ? Number(this.db.pragma('data_version', { simple: true })) : undefined;
      const last = this.last;
      if (last && version === last.version && last.prices === priceTableSnapshot() && this.unchanged(last.bounds, bounds)) {
        return { nodes: last.nodes, coverage: { ...last.coverage, ...bounds } };
      }
      const raw = this.read(q, bounds, TRACE_SCAN_LIMIT + 1), limited = raw.length > TRACE_SCAN_LIMIT;
      const observations = raw.slice(0, TRACE_SCAN_LIMIT).map(observation);
      const coverage: TraceCoverage = { ...bounds, scanned: observations.length, limit: TRACE_SCAN_LIMIT, limited, rejected: observations.filter((a) => !a).length };
      const recorded = this.recordedTextNodes(q.text, observations);
      return { observations, coverage, recorded, version };
    })();
    if (result.nodes) return { nodes: result.nodes, coverage: result.coverage };
    const { observations, coverage, recorded, version } = result;
    const needle = (typeof q.text === 'string' ? q.text.slice(0, 256) : '').toLowerCase();
    const children = new Set(observations.filter((a) => a?.parentSessionId === q.parentSessionId && a?.sessionId).map((a) => a!.sessionId));
    const nodes = traceNodes(observations.filter((a): a is TraceAttempt => a !== null))
      .filter((n) => !q.nodeId || n.id === q.nodeId)
      .filter((n) => !q.parentSessionId || children.has(n.sessionId))
      .filter((n) => !needle || recorded.has(n.id) || [n.id, ...n.models, ...n.efforts].some((s) => s.toLowerCase().includes(needle)));
    if (version !== undefined) this.last = { bounds, version, prices: priceTableSnapshot(), nodes, coverage };
    return { nodes, coverage };
  }
  attempts(q: TraceAttemptQuery | undefined): TraceAttemptPage {
    if (!q || typeof q !== 'object' || typeof q.nodeId !== 'string' || !q.nodeId) throw new Error('Trace node is required');
    const c = cursor(q.before), bounds = range({ from: q.from ?? c?.range.from, to: q.to ?? c?.range.to, source: q.source ?? c?.range.source });
    const key = JSON.stringify([bounds, q.nodeId]);
    if (c && (c.key !== key || !date(c.after[0]))) throw new Error('Trace cursor does not match query');
    const rows = this.db.transaction(() => this.read(q, bounds, TRACE_ATTEMPT_PAGE_SIZE + 1, c?.after))();
    const attempts = rows.slice(0, TRACE_ATTEMPT_PAGE_SIZE).map(observation).filter((a): a is TraceAttempt => a !== null && traceNodeId(a) === q.nodeId);
    const last = rows.slice(0, TRACE_ATTEMPT_PAGE_SIZE).at(-1), more = rows.length > TRACE_ATTEMPT_PAGE_SIZE;
    return { attempts, more, next: more && last ? JSON.stringify({ range: bounds, key, after: [last.at, last.id] }) : null, from: bounds.from, to: bounds.to };
  }
}
