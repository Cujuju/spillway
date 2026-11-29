import { addCounts, emptyCounts, localDay, localHourStart } from '@shared/activityCounts';
import { comboKey, taskStats, turnStats, type CompareQuery, type CompareReport, type CompareRow, type DaySpan, type TaskSums } from '@shared/activityCompare';
import { inScope, normalizeScope } from '@shared/activityScope';
import { promptTokens, tokenCost } from '@shared/modelPrices';
import type { Db } from './activityDb';
import type { ActivityTotal } from './activityTotals';
import { scopeClause } from './activityStore';
import { estimateQuotaWindows, planReachForCombo, type QuotaContext } from './quotaValue';
import { loadRetainedTurns, measureTurnSteps, scopedTurnRequests, type Request, type RetainedTurns, type Turn, type WindowRequest } from './retainedTurns';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Longest parent chain followed to a root; deeper or cyclic chains stop at the last session reached. */
const MAX_PARENT_DEPTH = 64;

const midnight = (day: string) => { const [y, m, d] = day.split('-').map(Number); return new Date(y!, m! - 1, d!).getTime(); };
/** Local calendar days from `from` through `to`, both included; rounding absorbs DST's 23- and 25-hour days. */
const daysThrough = (from: string, to: string) => Math.round((midnight(to) - midnight(from)) / DAY_MS) + 1;
const clip = (from: string | null, range: DaySpan): DaySpan | null => {
  if (from === null || from > range.to) return null;
  const start = from > range.from ? from : range.from;
  return { from: start, to: range.to, days: daysThrough(start, range.to) };
};

/** Renderer input arrives untyped over IPC. */
function normalizeQuery(raw: Partial<CompareQuery> | undefined): CompareQuery | null {
  const from = raw?.from, to = raw?.to;
  if (typeof from !== 'number' || typeof to !== 'number' || !Number.isFinite(from) || !Number.isFinite(to) || from > to) return null;
  return { scope: normalizeScope(raw?.scope), from, to };
}

/** Each combination's whole-range totals, retained tasks, per-turn steps, and implied plan reach; see CompareReport. */
export function compareActivity(
  db: Db,
  totals: Iterable<ActivityTotal>,
  raw: Partial<CompareQuery> | undefined,
  now: number,
  quota?: QuotaContext,
  retainedTurns: Pick<RetainedTurns, 'get'> = { get: loadRetainedTurns },
): CompareReport | null {
  const q = normalizeQuery(raw);
  if (!q) return null;
  const to = Math.min(q.to, now);
  const range: DaySpan = { from: localDay(q.from), to: localDay(to), days: daysThrough(localDay(q.from), localDay(to)) };
  const rows = new Map<string, CompareRow>();
  const providerWeights = new Map<string, Map<string, number>>();
  const authWeights = new Map<string, Map<string, number>>();
  const row = (model: string, effort: string) => {
    const key = comboKey({ model, effort });
    if (!rows.has(key)) rows.set(key, { key, model, effort, provider: null, whole: { ...emptyCounts(), promptTokens: 0 }, tasks: null, turns: null, asSubagentCostUsd: 0, planReach: null });
    return rows.get(key)!;
  };
  const addWeight = (map: Map<string, Map<string, number>>, key: string, item: string, weight: number) => {
    let bucket = map.get(key);
    if (!bucket) { bucket = new Map(); map.set(key, bucket); }
    bucket.set(item, (bucket.get(item) ?? 0) + weight);
  };
  const unknown = new Map<string, CompareReport['unknownEffort']['models'][number]>();
  let sharesFrom: string | null = null;
  for (const t of totals) {
    if (t.detailRequests > 0 && (sharesFrom === null || t.day < sharesFrom)) sharesFrom = t.day;
    const start = t.start ?? midnight(t.day);
    if (start < q.from || start > q.to || !inScope(q.scope, t)) continue;
    const model = t.effectiveModel ?? t.model;
    if (!t.reasoningEffort) {
      const u = unknown.get(model) ?? { model, requests: 0, costUsd: 0, unpricedRequests: 0 };
      u.requests += t.requests;
      u.costUsd += t.costUsd;
      u.unpricedRequests += t.unpricedRequests;
      unknown.set(model, u);
      continue;
    }
    const r = row(model, t.reasoningEffort);
    addCounts(r.whole, t);
    r.whole.promptTokens += promptTokens(t.provider, t);
    const weight = t.costUsd > 0 ? t.costUsd : t.requests;
    addWeight(providerWeights, r.key, t.provider, weight);
    if (t.authIndex) addWeight(authWeights, r.key, t.authIndex, weight);
  }
  const oldest = (db.prepare('SELECT min(day) AS day FROM requests').get() as { day: string | null }).day;
  const retained = clip(oldest, range);
  if (retained) {
    const clause = scopeClause(q.scope);
    let requests: readonly WindowRequest[] | undefined;
    const { turns } = retainedTurns.get(db, q.from, to, clause ? undefined : (window) => { requests = window; });
    const taskRequests = requests
      ? requests.filter(({ day }) => day >= retained.from && day <= retained.to)
      : taskRows(db, retained, clause);
    addTasks(taskRequests, q, rows, row);
    addTurns(turns, q, rows, row);
  }
  const quotaSummaries = quota && quota.samples.length > 0 && quota.credentials.length > 0
    ? estimateQuotaWindows(db, quota)
    : [];
  const allowedAccounts = q.scope.accounts ? new Set(q.scope.accounts) : null;
  for (const r of rows.values()) {
    const provs = providerWeights.get(r.key);
    if (provs?.size) {
      r.provider = [...provs.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
    }
    if (r.provider && quotaSummaries.length > 0) {
      r.planReach = planReachForCombo(quotaSummaries, r.provider, r.model, authWeights.get(r.key) ?? new Map(), allowedAccounts);
    }
  }
  const models = [...unknown.values()].filter((u) => u.requests > 0).sort((a, b) => b.costUsd - a.costUsd);
  return {
    combos: [...rows.values()].sort((a, b) => b.whole.costUsd - a.whole.costUsd || b.whole.requests - a.whole.requests),
    range, retained, shares: clip(sharesFrom, range),
    unknownEffort: { requests: models.reduce((n, u) => n + u.requests, 0), costUsd: models.reduce((n, u) => n + u.costUsd, 0), unpricedRequests: models.reduce((n, u) => n + u.unpricedRequests, 0), models },
  };
}

interface Task extends TaskSums { rootAt: string | null; firstAt: string }
type TaskRow = Pick<WindowRequest, 'id' | 'request' | 'recordedCost'>;

function* taskRows(db: Db, span: DaySpan, clause: ReturnType<typeof scopeClause>): Generator<TaskRow> {
  const sql = `SELECT id, event FROM requests WHERE day >= ? AND day <= ?${clause ? ` AND ${clause.sql}` : ''}`;
  const stored = db.prepare(sql).all(span.from, span.to, ...(clause?.params ?? [])) as { id: number; event: string }[];
  for (const { id, event } of stored) {
    const request = JSON.parse(event) as Request;
    yield { id, request, recordedCost: request.costUsd };
  }
}

/** Groups retained requests into tasks: a root session with its subagent, fork and compaction sessions; a sessionless request is its own task. */
function addTasks(stored: Iterable<TaskRow>, q: CompareQuery, rows: Map<string, CompareRow>, row: (model: string, effort: string) => CompareRow): void {
  const requests: TaskRow[] = [];
  const parents = new Map<string, string>();
  for (const storedRow of stored) {
    const e = storedRow.request;
    const hour = localHourStart(Date.parse(e.at));
    if (!(hour >= q.from && hour <= q.to)) continue;
    if (e.sessionId && e.parentSessionId && !parents.has(e.sessionId)) parents.set(e.sessionId, e.parentSessionId);
    if (e.reasoningEffort) requests.push(storedRow);
  }
  const rootOf = (session: string) => {
    let id = session;
    for (let depth = 0; depth < MAX_PARENT_DEPTH && parents.has(id) && parents.get(id) !== session; depth++) id = parents.get(id)!;
    return id;
  };
  const tasks = new Map<string, Task>();
  for (const { id, request: e, recordedCost } of requests) {
    const model = e.effectiveModel ?? e.model;
    const combo = row(model, e.reasoningEffort!).key;
    const root = e.sessionId ? rootOf(e.sessionId) : null;
    const taskKey = root ? `session:${root}` : e.traceId ? `trace:${e.traceId}` : `attempt:${id}`;
    const task = tasks.get(taskKey) ?? { combo, rootAt: null, firstAt: e.at, costUsd: 0, tokens: 0, requests: 0, byCombo: new Map() };
    tasks.set(taskKey, task);
    // Failed requests count too; their cost is usually zero.
    const counts = e.cacheWriteTokens == null ? { ...e, cacheWriteTokens: 0 } : e;
    const cost = recordedCost ?? tokenCost(e.provider, model, e.at, counts)?.usd ?? 0;
    task.costUsd += cost;
    task.tokens += promptTokens(e.provider, counts) + e.outputTokens;
    task.requests += 1;
    task.byCombo.set(combo, (task.byCombo.get(combo) ?? 0) + cost);
    // A task counts under its root session's first combination, else its first request's.
    const isRoot = root !== null && e.sessionId === root;
    if (isRoot ? task.rootAt === null || e.at < task.rootAt : task.rootAt === null && e.at < task.firstAt) task.combo = combo;
    if (isRoot && (task.rootAt === null || e.at < task.rootAt)) task.rootAt = e.at;
    if (e.at < task.firstAt) task.firstAt = e.at;
  }
  const started = new Map<string, Task[]>();
  for (const task of tasks.values()) {
    let list = started.get(task.combo);
    if (!list) { list = []; started.set(task.combo, list); }
    list.push(task);
    for (const [combo, cost] of task.byCombo) if (combo !== task.combo) rows.get(combo)!.asSubagentCostUsd += cost;
  }
  for (const [combo, list] of started) rows.get(combo)!.tasks = taskStats(combo, list);
}

/** Per-user-turn step and thinking-step counts via RetainedTurns so subagents roll into their parent turns. */
function addTurns(
  turns: Turn[],
  q: CompareQuery,
  rows: Map<string, CompareRow>,
  row: (model: string, effort: string) => CompareRow,
): void {
  const byCombo = new Map<string, { steps: number; thinkingSteps: number | null }[]>();
  for (const t of turns) {
    if (!t.first.reasoningEffort) continue;
    const hour = localHourStart(Date.parse(t.first.at));
    if (hour < q.from || hour > q.to) continue;
    const scoped = scopedTurnRequests(t, q.scope);
    const measured = measureTurnSteps(scoped);
    if (!measured.steps) continue;
    const combo = row(t.first.effectiveModel ?? t.first.model, t.first.reasoningEffort).key;
    const list = byCombo.get(combo) ?? [];
    list.push(measured);
    byCombo.set(combo, list);
  }
  for (const [combo, list] of byCombo) rows.get(combo)!.turns = turnStats(list);
}
