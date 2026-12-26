import { localDay } from '@shared/activityCounts';
import { quantile } from '@shared/activityCompare';
import { normalizeScope } from '@shared/activityScope';
import {
  type ColdMissSummary,
  type CostAnatomy,
  type PromptBucketId,
  type PromptBucketStat,
  type TopWasteSession,
  type WasteDriverTag,
  type WasteQuery,
  type WasteReport,
} from '@shared/activityWaste';
import { promptTokens, tokenCostBreakdown } from '@shared/modelPrices';
import type { Db } from './activityDb';
import { clipDaySpan, daySpan } from './activityDaySpan';
import { partialSessions, readWasteRows, sessionPredecessors, type SessionPredecessor } from './activityWasteRequests';
import { oldestRetainedDay } from './requestPrune';
import { RetainedRequests } from './retainedRequests';

const P90 = 0.9;
const PROMPT_100K = 100_000;
const PROMPT_200K = 200_000;
const PROMPT_350K = 350_000;
/** Large prompt cutoff where a cold cache miss meaningfully burns quota. */
const COLD_MISS_MIN_PROMPT = 80_000;
/** Minimum uncached+written tokens on a cold miss to separate from normal prompt growth. */
const COLD_MISS_MIN_COLD_TOKENS = 50_000;
/** Cache hit ceiling for a cold cache miss on a large prompt. */
const COLD_MISS_MAX_CACHE_HIT = 0.7;
/** Standard provider prompt-cache TTL (5 minutes); gaps beyond this classify as idle wakeups. */
const IDLE_CACHE_TTL_MS = 5 * 60_000;
/** Sessions with large prompts and cache hit below 85% get a low-cache driver tag. */
const LOW_CACHE_THRESHOLD = 0.85;
const TOP_SESSIONS_LIMIT = 15;

const BUCKET_DEFS: readonly { id: PromptBucketId; label: string }[] = [
  { id: 'under100k', label: '≤ 100K' },
  { id: '100kTo200k', label: '100K – 200K' },
  { id: '200kTo350k', label: '200K – 350K' },
  { id: 'over350k', label: '> 350K' },
];

function normalizeQuery(raw: Partial<WasteQuery> | undefined): WasteQuery | null {
  const from = raw?.from, to = raw?.to;
  if (typeof to !== 'number' || !Number.isFinite(to)) return null;
  if (from !== null && (typeof from !== 'number' || !Number.isFinite(from) || from > to)) return null;
  return { scope: normalizeScope(raw?.scope), from, to };
}

function bucketFor(prompt: number): PromptBucketId {
  if (prompt <= PROMPT_100K) return 'under100k';
  if (prompt <= PROMPT_200K) return '100kTo200k';
  if (prompt <= PROMPT_350K) return '200kTo350k';
  return 'over350k';
}

interface ModelCombo {
  provider: string;
  model: string;
  effort: string | null;
  cost: number;
  requests: number;
}

interface SessionAcc {
  sessionId: string;
  requests: number;
  costUsd: number;
  promptSum: number;
  cachedSum: number;
  maxPromptTokens: number;
  coldMissUsd: number;
  idleWakes: number;
  midTurnMisses: number;
  effortSwitches: number;
  modelSwitches: number;
  firstAt: string;
  lastAt: string;
  modelCost: ModelCombo[];
  previous?: SessionPredecessor;
}

function sessionDrivers(s: SessionAcc, cacheHitRate: number): WasteDriverTag[] {
  const drivers: WasteDriverTag[] = [];
  if (s.maxPromptTokens > PROMPT_350K) drivers.push('over350k');
  else if (s.maxPromptTokens > PROMPT_200K) drivers.push('over200k');
  if (s.idleWakes > 0) drivers.push('idleWakes');
  if (s.midTurnMisses > 0) drivers.push('midTurnMisses');
  if (s.effortSwitches > 0) drivers.push('effortSwitch');
  if (s.modelSwitches > 0) drivers.push('modelSwitch');
  if (s.maxPromptTokens > PROMPT_100K && cacheHitRate < LOW_CACHE_THRESHOLD) drivers.push('lowCache');
  return drivers;
}

/** Summarizes prompt bloat, cost anatomy, cold cache misses, and top burn sessions from retained requests. */
export function wasteActivity(db: Db, raw: Partial<WasteQuery> | undefined, now: number, requests = new RetainedRequests()): WasteReport | null {
  const q = normalizeQuery(raw);
  if (!q) return null;
  const report = () => readWasteActivity(db, q, now, requests);
  return db.inTransaction ? report() : db.transaction(report)();
}

/** Count session rows in the same snapshot used to read the report range. */
function readWasteActivity(db: Db, q: WasteQuery, now: number, held: RetainedRequests): WasteReport {
  const to = Math.min(q.to, now);
  const toDay = localDay(to);
  const oldest = oldestRetainedDay(db);

  const buckets = new Map<PromptBucketId, { requests: number; costUsd: number }>(
    BUCKET_DEFS.map((b) => [b.id, { requests: 0, costUsd: 0 }]),
  );
  const anatomy: CostAnatomy = { uncachedInputUsd: 0, cacheWriteUsd: 0, cacheReadUsd: 0, outputUsd: 0 };
  const coldMisses: ColdMissSummary = {
    total: { requests: 0, costUsd: 0 },
    afterIdle: { requests: 0, costUsd: 0 },
    midTurn: { requests: 0, costUsd: 0 },
    unclassified: { requests: 0, costUsd: 0 },
    effortSwitches: 0,
    modelSwitches: 0,
  };

  let requests = 0, pricedRequests = 0, unpricedRequests = 0, failedRequests = 0;
  let totalCostUsd = 0, promptSum = 0;
  const prompts: number[] = [];
  const sessions = new Map<string, SessionAcc>();
  let earliestEligibleDay: string | null = null;

  if (oldest !== null) {
    const rows = readWasteRows(db, q, to, held);
    if (rows.length > 0) earliestEligibleDay = localDay(rows[0]!.atMs);
    const partial = partialSessions(db, rows);
    const predecessors = sessionPredecessors(db, [...partial], to);

    for (const { id, atMs, e } of rows) {
      requests += 1;
      if (e.failed) failedRequests += 1;
      const model = e.effectiveModel ?? e.model;
      const usage = e.cacheWriteTokens == null ? { ...e, cacheWriteTokens: 0 } : e;
      const prompt = promptTokens(e.provider, usage);
      const cached = Math.min(prompt, Math.max(0, e.cachedTokens ?? 0));
      const parts = tokenCostBreakdown(e.provider, model, e.at, usage);
      const usd = parts?.usd ?? 0;
      if (parts) {
        pricedRequests += 1;
        totalCostUsd += usd;
        anatomy.uncachedInputUsd += parts.uncachedInputUsd;
        anatomy.cacheWriteUsd += parts.cacheWriteUsd;
        anatomy.cacheReadUsd += parts.cacheReadUsd;
        anatomy.outputUsd += parts.outputUsd;
      } else {
        unpricedRequests += 1;
      }
      promptSum += prompt;
      prompts.push(prompt);
      const b = buckets.get(bucketFor(prompt))!;
      b.requests += 1;
      b.costUsd += usd;

      let sess: SessionAcc | undefined;
      if (e.sessionId) {
        sess = sessions.get(e.sessionId);
        if (!sess) {
          sess = {
            sessionId: e.sessionId, requests: 0, costUsd: 0, promptSum: 0, cachedSum: 0, maxPromptTokens: 0,
            coldMissUsd: 0, idleWakes: 0, midTurnMisses: 0, effortSwitches: 0, modelSwitches: 0,
            firstAt: e.at, lastAt: e.at, modelCost: [],
          };
          sessions.set(e.sessionId, sess);
        } else {
          sess.lastAt = e.at;
        }
      }

      let pred = predecessors.get(id);
      if (sess && !partial.has(sess.sessionId)) {
        pred = sess.previous;
        sess.previous = { atMs, model, effort: e.reasoningEffort ?? null };
      }
      if (pred) {
        if (model !== pred.model) {
          coldMisses.modelSwitches += 1;
          if (sess) sess.modelSwitches += 1;
        } else if (pred.effort && e.reasoningEffort && e.reasoningEffort !== pred.effort) {
          coldMisses.effortSwitches += 1;
          if (sess) sess.effortSwitches += 1;
        }
      }

      const coldTokens = Math.max(0, prompt - cached);
      const cacheHit = prompt > 0 ? cached / prompt : 1;
      const isColdMiss = prompt > COLD_MISS_MIN_PROMPT && coldTokens > COLD_MISS_MIN_COLD_TOKENS && cacheHit < COLD_MISS_MAX_CACHE_HIT;
      if (isColdMiss) {
        const coldUsd = parts ? parts.uncachedInputUsd + parts.cacheWriteUsd : 0;
        coldMisses.total.requests += 1;
        coldMisses.total.costUsd += coldUsd;
        if (!pred) {
          coldMisses.unclassified.requests += 1;
          coldMisses.unclassified.costUsd += coldUsd;
        } else if (atMs - pred.atMs > IDLE_CACHE_TTL_MS) {
          coldMisses.afterIdle.requests += 1;
          coldMisses.afterIdle.costUsd += coldUsd;
          if (sess) sess.idleWakes += 1;
        } else {
          coldMisses.midTurn.requests += 1;
          coldMisses.midTurn.costUsd += coldUsd;
          if (sess) sess.midTurnMisses += 1;
        }
        if (sess) sess.coldMissUsd += coldUsd;
      }

      if (sess) {
        sess.requests += 1;
        sess.costUsd += usd;
        sess.promptSum += prompt;
        sess.cachedSum += cached;
        if (prompt > sess.maxPromptTokens) sess.maxPromptTokens = prompt;
        const effort = e.reasoningEffort ?? null;
        // A session has a combination or two, so comparing them beats building a key per request.
        let mc = sess.modelCost.find((c) => c.model === model && (c.effort ?? '') === (effort ?? '') && c.provider === e.provider);
        if (!mc) { mc = { provider: e.provider, model, effort, cost: 0, requests: 0 }; sess.modelCost.push(mc); }
        mc.cost += usd;
        mc.requests += 1;
      }
    }
  }

  const sortedPrompts = Float64Array.from(prompts).sort();
  const promptBuckets: PromptBucketStat[] = BUCKET_DEFS.map(({ id, label }) => {
    const b = buckets.get(id)!;
    return { id, label, requests: b.requests, costUsd: b.costUsd, share: totalCostUsd > 0 ? b.costUsd / totalCostUsd : 0 };
  });
  const over200kCostUsd = buckets.get('200kTo350k')!.costUsd + buckets.get('over350k')!.costUsd;

  const topSessions: TopWasteSession[] = [...sessions.values()]
    .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests)
    .slice(0, TOP_SESSIONS_LIMIT)
    .map((s) => {
      const primary = s.modelCost.sort((a, b) => b.cost - a.cost || b.requests - a.requests)[0]!;
      const cacheHitRate = s.promptSum > 0 ? s.cachedSum / s.promptSum : 0;
      return {
        sessionId: s.sessionId,
        provider: primary.provider,
        model: primary.model,
        effort: primary.effort,
        requests: s.requests,
        costUsd: s.costUsd,
        maxPromptTokens: s.maxPromptTokens,
        avgPromptTokens: Math.round(s.promptSum / s.requests),
        cacheHitRate,
        coldMissUsd: s.coldMissUsd,
        idleWakes: s.idleWakes,
        midTurnMisses: s.midTurnMisses,
        effortSwitches: s.effortSwitches,
        modelSwitches: s.modelSwitches,
        drivers: sessionDrivers(s, cacheHitRate),
        firstAt: s.firstAt,
        lastAt: s.lastAt,
      };
    });

  const fromDay = q.from === null
    ? (earliestEligibleDay ?? (oldest !== null && oldest <= toDay ? oldest : toDay))
    : localDay(q.from);
  const range = daySpan(fromDay, toDay);
  const effectiveOldest = earliestEligibleDay !== null && (oldest === null || earliestEligibleDay < oldest) ? earliestEligibleDay : oldest;
  const retained = clipDaySpan(effectiveOldest, range);

  return {
    range,
    retained,
    requests,
    pricedRequests,
    unpricedRequests,
    failedRequests,
    totalCostUsd,
    avgPromptTokens: requests > 0 ? Math.round(promptSum / requests) : 0,
    p90PromptTokens: sortedPrompts.length > 0 ? Math.round(quantile(sortedPrompts, P90)) : 0,
    over200kCostUsd,
    over200kShare: totalCostUsd > 0 ? over200kCostUsd / totalCostUsd : 0,
    anatomy,
    promptBuckets,
    coldMisses,
    topSessions,
  };
}
