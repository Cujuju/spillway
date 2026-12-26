import { addCounts, emptyCounts, localDay, localHourStart } from '@shared/activityCounts';
import { comboKey, taskStats, turnStats, type CompareQuery, type CompareReport, type CompareRow, type DaySpan, type TaskSums } from '@shared/activityCompare';
import { inScope, normalizeScope } from '@shared/activityScope';
import { priceTableSnapshot, promptTokens, tokenCost } from '@shared/modelPrices';
import { appTimeZone } from '@shared/timeFormat';
import type { Db } from './activityDb';
import { clipDaySpan, daySpan, localMidnight } from './activityDaySpan';
import type { ActivityTotal } from './activityTotals';
import { estimateQuotaWindows, planReachForCombo, type QuotaContext } from './quotaValue';
import { measureTurnSteps, scopedTurnRequests, type RequestWindow, type RetainedTurnsGetter, type Turn, type WindowRequest } from './retainedTurns';
import { oldestRetainedDay } from './requestPrune';

/** Longest parent chain followed to a root; deeper or cyclic chains stop at the last session reached. */
const MAX_PARENT_DEPTH = 64;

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
  quota: QuotaContext | undefined,
  getTurns: RetainedTurnsGetter,
): CompareReport | null {
  const q = normalizeQuery(raw);
  if (!q) return null;
  const to = Math.min(q.to, now);
  const range = daySpan(localDay(q.from), localDay(to));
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
    const start = t.start ?? localMidnight(t.day);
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
  const oldest = oldestRetainedDay(db);
  const retained = clipDaySpan(oldest, range);
  let window: RequestWindow | undefined;
  if (retained) {
    const { turns } = getTurns(q.from, to, (loaded) => { window = loaded; });
    for (const detail of retainedDetails(window?.rows ?? [], turns, q, retained)) Object.assign(row(detail.model, detail.effort), detail);
  }
  const quotaSummaries = quota && quota.samples.length > 0 && quota.credentials.length > 0
    ? estimateQuotaWindows(db, quota, undefined, window)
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
    range, retained, shares: clipDaySpan(sharesFrom, range),
    unknownEffort: { requests: models.reduce((n, u) => n + u.requests, 0), costUsd: models.reduce((n, u) => n + u.costUsd, 0), unpricedRequests: models.reduce((n, u) => n + u.unpricedRequests, 0), models },
  };
}

interface Task extends TaskSums { rootAt: string | null; firstAt: string }
type Detail = Pick<CompareRow, 'key' | 'model' | 'effort' | 'tasks' | 'turns' | 'asSubagentCostUsd'>;
type DetailRow = (model: string, effort: string) => Detail;

// A changed request replaces the turn array, including changes outside the window that affect a session tree.
const details = new WeakMap<Turn[], { inputs: string; prices: string; to: number; next: number; rows: Detail[] }>();

function retainedDetails(window: readonly WindowRequest[], turns: Turn[], q: CompareQuery, retained: DaySpan): Detail[] {
  const inputs = JSON.stringify([q.from, q.scope, retained, appTimeZone()]);
  const prices = priceTableSnapshot();
  const last = details.get(turns);
  if (last && last.inputs === inputs && last.prices === prices && last.to <= q.to && q.to < last.next) return structuredClone(last.rows);
  const rows = new Map<string, Detail>();
  const row: DetailRow = (model, effort) => {
    const key = comboKey({ model, effort });
    if (!rows.has(key)) rows.set(key, { key, model, effort, tasks: null, turns: null, asSubagentCostUsd: 0 });
    return rows.get(key)!;
  };
  let next = Infinity;
  const includesHour = (at: string) => {
    const hour = localHourStart(Date.parse(at));
    if (hour > q.to) next = Math.min(next, hour);
    return hour >= q.from && hour <= q.to;
  };
  // Filter tasks, leaving whole session trees intact for turn grouping.
  const tasks = window.filter(({ day, request }) => day >= retained.from && day <= retained.to && inScope(q.scope, request) && includesHour(request.at));
  addTasks(tasks, rows, row);
  addTurns(turns, q, rows, row, includesHour);
  const result = [...rows.values()];
  details.set(turns, { inputs, prices, to: q.to, next, rows: result });
  return structuredClone(result);
}

/** Groups retained requests into tasks: a root session with its subagent, fork and compaction sessions; a sessionless request is its own task. */
function addTasks(stored: WindowRequest[], rows: Map<string, Detail>, row: DetailRow): void {
  const requests: WindowRequest[] = [];
  const parents = new Map<string, string>();
  for (const storedRow of stored) {
    const e = storedRow.request;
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
  rows: Map<string, Detail>,
  row: DetailRow,
  includesHour: (at: string) => boolean,
): void {
  const byCombo = new Map<string, { steps: number; thinkingSteps: number | null }[]>();
  for (const t of turns) {
    if (!t.first.reasoningEffort) continue;
    if (!includesHour(t.first.at)) continue;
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
