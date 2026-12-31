import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reportsCacheWrites, tokenCost } from '@shared/modelPrices';
import type { QuotaWindowSummary } from '@shared/quotaValue';
import { MAX_SESSION_SET, type SessionSetReport } from '@shared/sessionUsage';
import type { ActivityEvent } from '@shared/types';
import { ActivityLog } from './activityStore';
import { openActivityDb } from './activityDb';
import { quotaShares, SESSION_USAGE_SQL } from './sessionUsage';
import { USAGE_MATCH_TOLERANCE_MS } from './usageMerge';

const dir = mkdtempSync(path.join(tmpdir(), 'spillway-session-usage-'));
const RETENTION_DAYS = 30;
// Replayed events from five days before the cutoff must stay visible after their predecessors are pruned.
const REPLAY_RETENTION_DAYS = RETENTION_DAYS + 7;
const DAY_MINUTES = 24 * 60;
let log: ActivityLog;
let sequence = 0;
beforeEach(() => { log = new ActivityLog({ activityDb: path.join(dir, `${sequence++}.db`), legacyActivityDir: path.join(dir, 'absent'), databaseKey: 'ab'.repeat(32), retentionDays: RETENTION_DAYS }); });
afterEach(() => log.close());
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const now = Date.now();
const event = (minutesAgo: number, patch: Partial<ActivityEvent>): ActivityEvent => ({
  at: new Date(now - minutesAgo * 60_000).toISOString(), requestId: `r${sequence++}`, selectionId: null, upstreamId: null, source: 'proxy',
  provider: 'claude', model: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5', reasoningEffort: 'high', authIndex: 'a', stream: true, failed: false,
  statusCode: 200, error: null, latencyMs: 10, ttftMs: 1, inputTokens: 1000, outputTokens: 500, cachedTokens: 0, cacheWriteTokens: 0,
  sessionId: null, movedFrom: null, userAgent: null, client: 'cli', ...patch,
});
const cost = (e: ActivityEvent) => tokenCost(e.provider, e.effectiveModel ?? e.model, e.at, e)!.usd;
const report = (...sessions: string[]): SessionSetReport => log.sessionUsage({ sessions })!;
const ids = (r: SessionSetReport) => r.sessions.map((s) => s.sessionId).sort();

describe('sessionSetReport', () => {
  it('includes every descendant: parent-linked subagents, forks, grandchildren and :agent: sessions without a link', () => {
    const tree = [
      event(50, { sessionId: 'claude:s1' }),
      event(40, { sessionId: 'claude:s1:agent:x', parentSessionId: 'claude:s1', sessionKind: 'subagent' }),
      event(35, { sessionId: 'claude:s1:agent:y' }),
      event(30, { sessionId: 'claude:fork', parentSessionId: 'claude:s1', sessionKind: 'fork' }),
      event(20, { sessionId: 'claude:grandchild', parentSessionId: 'claude:fork', sessionKind: 'compaction' }),
    ];
    for (const e of tree) log.append(e);
    const r = report('claude:s1');
    expect(r.status).toBe('complete');
    expect(ids(r)).toEqual(['claude:fork', 'claude:grandchild', 'claude:s1', 'claude:s1:agent:x', 'claude:s1:agent:y']);
    expect(r.roots).toEqual([{ sessionId: 'claude:s1', found: true, descendants: 4 }]);
    expect(r.sessions.every((s) => s.root === 'claude:s1')).toBe(true);
    expect(r.total).toMatchObject({ requests: 5 });
    expect(r.total!.costUsd).toBeCloseTo(tree.reduce((sum, e) => sum + cost(e), 0));
    expect(r.byModel).toMatchObject([{ provider: 'claude', model: 'claude-opus-5-5', effort: 'high', counts: { requests: 5 } }]);
  });

  it('excludes unrelated sessions, including ones whose ID only shares a prefix', () => {
    log.append(event(30, { sessionId: 'claude:s1' }));
    log.append(event(25, { sessionId: 'claude:s10' }));
    log.append(event(20, { sessionId: 'claude:s10:agent:z', parentSessionId: 'claude:s10' }));
    log.append(event(15, { sessionId: 'claude:other', parentSessionId: 'claude:elsewhere' }));
    log.append(event(10, { sessionId: null }));
    const r = report('claude:s1');
    expect(ids(r)).toEqual(['claude:s1']);
    expect(r.total).toMatchObject({ requests: 1 });
  });

  it('finds a root with only retained descendant requests', () => {
    log.append(event(30, { sessionId: 'claude:p:agent:x', parentSessionId: 'claude:p' }));
    expect(report('claude:p')).toMatchObject({ status: 'complete', roots: [{ found: true, descendants: 1 }], total: { requests: 1 } });
  });

  it('finds an ancestor even when its only retained descendant is also a root', () => {
    log.append(event(30, { sessionId: 'claude:p:agent:x', parentSessionId: 'claude:p' }));
    expect(report('claude:p:agent:x', 'claude:p')).toMatchObject({ status: 'complete', roots: [{ found: true }, { found: true }], total: { requests: 1 } });
    expect(report('claude:p', 'claude:p:agent:x')).toMatchObject({ status: 'complete', roots: [{ found: true }, { found: true }], total: { requests: 1 } });
  });

  it('counts a child whose parent link arrived after its requests', () => {
    log.append(event(30, { sessionId: 'claude:s1' }));
    log.append(event(20, { sessionId: 'claude:late', source: 'client-log' }));
    expect(ids(report('claude:s1'))).toEqual(['claude:s1']);
    log.relinkParents(new Map([['claude:late', 'claude:s1']]));
    const r = report('claude:s1');
    expect(ids(r)).toEqual(['claude:late', 'claude:s1']);
    expect(r.sessions.find((s) => s.sessionId === 'claude:late')?.parentSessionId).toBe('claude:s1');
    expect(r.total).toMatchObject({ requests: 2 });
  });

  it('withholds totals when requests of the set aged out, and names them', async () => {
    const old = event((RETENTION_DAYS + 5) * DAY_MINUTES, { sessionId: 'claude:s1' });
    const oldAgent = event((RETENTION_DAYS + 5) * DAY_MINUTES, { sessionId: 'claude:s1:agent:gone' });
    for (const e of [old, oldAgent, event(30, { sessionId: 'claude:s1' }), event((RETENTION_DAYS + 5) * DAY_MINUTES, { sessionId: 'claude:s2' })]) log.append(e);
    await log.prune();
    const r = report('claude:s1');
    expect(r.status).toBe('expired');
    expect(r.expired.requests).toBe(2);
    expect(r.expired.sessions).toEqual(['claude:s1', 'claude:s1:agent:gone']);
    expect(r.expired.costUsd).toBeCloseTo(cost(old) + cost(oldAgent));
    expect(r.total).toBeNull();
    expect(r.byModel).toBeNull();
    expect(r.quota).toBeNull();
    expect(ids(r)).toEqual(['claude:s1']);
  });

  it('marks a wholly expired root as found but expired', async () => {
    log.append(event((RETENTION_DAYS + 5) * DAY_MINUTES, { sessionId: 'claude:s1' }));
    await log.prune();
    const r = report('claude:s1');
    expect(r.roots).toEqual([{ sessionId: 'claude:s1', found: true, descendants: 0 }]);
    expect(r.status).toBe('expired');
  });

  it('withholds totals when a parent-linked fork has entirely aged out', async () => {
    await log.prune();
    log.append(event((RETENTION_DAYS + 6) * DAY_MINUTES, { sessionId: 'claude:s1' }));
    log.append(event((RETENTION_DAYS + 5) * DAY_MINUTES, { sessionId: 'claude:f', parentSessionId: 'claude:s1', sessionKind: 'fork' }));
    log.append(event(30, { sessionId: 'claude:s1' }));
    await log.prune();
    expect(report('claude:s1')).toMatchObject({ status: 'expired', roots: [{ descendants: 0 }], total: null });
  });

  it('withholds totals when a root has no record at all', () => {
    log.append(event(30, { sessionId: 'claude:s1' }));
    const r = report('claude:s1', 'claude:typo');
    expect(r.status).toBe('unknown');
    expect(r.roots.find((x) => x.sessionId === 'claude:typo')?.found).toBe(false);
    expect(r.total).toBeNull();
  });

  it('adds input across providers only in normalized fields, leaving raw inputTokens as reported (#547)', () => {
    // Claude reports uncached input apart from cache; Codex and Antigravity include cache reads (and Codex writes) in input.
    const claude = event(30, { sessionId: 'claude:s1', inputTokens: 1_000, cachedTokens: 9_000, cacheWriteTokens: 500 });
    const switched = event(25, { sessionId: 'claude:s1', provider: 'antigravity', model: 'gemini-3.1-pro', effectiveModel: 'gemini-3.1-pro', inputTokens: 6_000, cachedTokens: 5_000 });
    const child = event(20, { sessionId: 'codex:t1', parentSessionId: 'claude:s1', provider: 'codex', model: 'gpt-6.1-sol', effectiveModel: 'gpt-6.1-sol', inputTokens: 10_000, cachedTokens: 7_000, cacheWriteTokens: 1_000 });
    for (const e of [claude, switched, child]) log.append(e);
    const r = report('claude:s1');
    expect(r.status).toBe('complete');
    expect(r.total).toMatchObject({ inputTokens: 17_000, uncachedInputTokens: 1_000 + 1_000 + 2_000, promptTokens: 10_500 + 6_000 + 10_000 });
    const session = (id: string) => r.sessions.find((s) => s.sessionId === id)!.counts;
    expect(session('claude:s1')).toMatchObject({ inputTokens: 7_000, uncachedInputTokens: 2_000, promptTokens: 16_500 });
    expect(session('codex:t1')).toMatchObject({ inputTokens: 10_000, uncachedInputTokens: 2_000, promptTokens: 10_000 });
    const model = (provider: string) => r.byModel!.find((m) => m.provider === provider)!.counts;
    expect(model('claude')).toMatchObject({ uncachedInputTokens: 1_000, promptTokens: 10_500 });
    expect(model('antigravity')).toMatchObject({ uncachedInputTokens: 1_000, promptTokens: 6_000 });
    expect(model('codex')).toMatchObject({ uncachedInputTokens: 2_000, promptTokens: 10_000 });
  });

  it('gives total, sessions and byModel the same normalized input, each with cache reads and writes making up the prompt', () => {
    log.append(event(30, { sessionId: 'claude:s1', inputTokens: 300, cachedTokens: 700, cacheWriteTokens: 50 }));
    log.append(event(20, { sessionId: 'codex:t1', parentSessionId: 'claude:s1', provider: 'codex', model: 'gpt-6.1-sol', effectiveModel: 'gpt-6.1-sol', inputTokens: 900, cachedTokens: 600, cacheWriteTokens: 100 }));
    log.append(event(10, { sessionId: 'claude:s1:agent:x', provider: 'gemini', model: 'gemini-3.1-pro', effectiveModel: 'gemini-3.1-pro', inputTokens: 400, cachedTokens: 100 }));
    const r = report('claude:s1');
    const sum = (rows: { counts: { uncachedInputTokens: number; promptTokens: number } }[]) => ({
      uncachedInputTokens: rows.reduce((n, x) => n + x.counts.uncachedInputTokens, 0),
      promptTokens: rows.reduce((n, x) => n + x.counts.promptTokens, 0),
    });
    expect(r.total).toMatchObject(sum(r.sessions));
    expect(r.total).toMatchObject(sum(r.byModel!));
    for (const { provider, counts } of r.byModel!) {
      const writes = reportsCacheWrites(provider) ? counts.cacheWriteTokens : 0;
      expect(counts.uncachedInputTokens + counts.cachedTokens + writes).toBe(counts.promptTokens);
    }
  });

  it('counts a request matched across proxy and client log once', () => {
    log.append(event(30, { sessionId: 'claude:s1', upstreamId: 'msg_1' }));
    log.append(event(29, { sessionId: 'claude:s1', upstreamId: 'msg_1', source: 'client-log', requestId: 'client-1' }));
    const r = report('claude:s1');
    expect(r.status).toBe('complete');
    expect(r.total).toMatchObject({ requests: 1 });
  });

  it.each([null, 'claude:s1'])('counts an expired matched pair once with proxy session %s', async (sessionId) => {
    await log.prune();
    const old = (RETENTION_DAYS + 5) * DAY_MINUTES;
    const proxy = event(old, { sessionId, upstreamId: 'msg_x' });
    log.append(proxy);
    log.append(event(old, { sessionId: 'claude:s1', upstreamId: 'msg_x', source: 'client-log', effectiveModel: 'claude-fable-5-2' }));
    log.append(event(30, { sessionId: 'claude:s1' }));
    await log.prune();
    const r = report('claude:s1');
    expect(r).toMatchObject({ status: 'expired', expired: { requests: 1 }, total: null });
    if (sessionId) expect(r.expired.costUsd).toBeCloseTo(cost(proxy), 8);
  });

  // Reused by an unmatched request, a pair with an upstream ID, and a pair with identical tokens but no upstream ID.
  it.each([
    { upstreamId: null, inputTokens: 2000, paired: false },
    { upstreamId: 'msg_new', inputTokens: 2000, paired: true },
    { upstreamId: null, inputTokens: 1000, paired: true },
  ])('detects an expired matched client log after its proxy row ID is reused (%o)', async ({ upstreamId, inputTokens, paired }) => {
    await log.prune();
    const old = (RETENTION_DAYS + 5) * DAY_MINUTES;
    const proxy = log.append(event(old, { upstreamId: 'msg_x' }))!;
    const oldClient = event(old, { sessionId: 'claude:s1', upstreamId: 'msg_x', source: 'client-log' });
    log.append(oldClient);
    await log.prune();
    const recent = { sessionId: 'claude:s1', upstreamId, inputTokens };
    expect(log.append(event(30, recent))?.id).toBe(proxy.id);
    if (paired) expect(log.append(event(30, { ...recent, source: 'client-log' }))?.id).toBe(proxy.id);
    const r = report('claude:s1');
    expect(r).toMatchObject({ status: 'expired', expired: { requests: 1 }, total: null });
    expect(r.expired.costUsd).toBeCloseTo(cost(oldClient), 8);
  });

  it.each([
    { upstreamId: 'msg_new', inputTokens: 2000 },
    { upstreamId: null, inputTokens: 1000 },
  ])('keeps a retained session complete when its matched pair reuses a pruned proxy row ID (%o)', async ({ upstreamId, inputTokens }) => {
    await log.prune();
    const old = (RETENTION_DAYS + 5) * DAY_MINUTES;
    const oldProxy = log.append(event(old, { sessionId: 'claude:old', upstreamId: 'msg_old' }))!;
    log.append(event(old, { sessionId: 'claude:old', upstreamId: 'msg_old', source: 'client-log' }));
    await log.prune();
    const recentProxy = event(30, { sessionId: 'claude:new', upstreamId, inputTokens });
    expect(log.append(recentProxy)?.id).toBe(oldProxy.id);
    expect(log.append(event(30, { sessionId: 'claude:new', upstreamId, inputTokens, source: 'client-log' }))?.id).toBe(oldProxy.id);
    expect(report('claude:new')).toMatchObject({
      status: 'complete',
      expired: { requests: 0, costUsd: 0, sessions: [] },
      total: { requests: 1 },
    });
    expect(report('claude:old')).toMatchObject({ status: 'expired', expired: { requests: 1 }, total: null });
  });

  it('counts multiple expired pairs on a recycled row ID', async () => {
    await log.prune();
    const old1 = (RETENTION_DAYS + 6) * DAY_MINUTES;
    const old2 = (RETENTION_DAYS + 5) * DAY_MINUTES;
    const p1 = log.append(event(old1, { sessionId: 'claude:s1', upstreamId: 'msg_1' }))!;
    log.append(event(old1, { sessionId: 'claude:s1', upstreamId: 'msg_1', source: 'client-log' }));
    await log.prune();
    const p2 = log.append(event(old2, { upstreamId: 'msg_2' }))!;
    expect(p2.id).toBe(p1.id);
    log.append(event(old2, { sessionId: 'claude:s1', upstreamId: 'msg_2', source: 'client-log' }));
    await log.prune();
    expect(report('claude:s1')).toMatchObject({ status: 'expired', expired: { requests: 2 }, total: null });
  });

  it('stays expired when a pruned client log also matches a retained fallback pair on the recycled row ID', async () => {
    await log.prune();
    const old = (RETENTION_DAYS + 5) * DAY_MINUTES;
    const oldProxy = log.append(event(old, { upstreamId: 'msg_old' }))!;
    const oldClient = event(old, { sessionId: 'claude:s1', upstreamId: 'msg_old', source: 'client-log' });
    log.append(oldClient);
    await log.prune();
    await log.setRetention(REPLAY_RETENTION_DAYS);
    const nearProxy = log.append(event(old - 1, { sessionId: 'claude:s1', upstreamId: null }))!;
    expect(nearProxy.id).toBe(oldProxy.id);
    expect(log.append(event(old - 1, { sessionId: 'claude:s1', upstreamId: null, source: 'client-log' }))?.id).toBe(oldProxy.id);
    const r = report('claude:s1');
    expect(r).toMatchObject({ status: 'expired', expired: { requests: 1 }, total: null });
    expect(r.expired.costUsd).toBeCloseTo(cost(oldClient), 8);
  });

  it('keeps a retained fallback subagent complete when a sibling exact pair previously used its row ID', async () => {
    await log.prune();
    const old = (RETENTION_DAYS + 5) * DAY_MINUTES;
    const oldProxy = log.append(event(old, { sessionId: 'claude:s:agent:old', upstreamId: 'msg_old' }))!;
    log.append(event(old, { sessionId: 'claude:s:agent:old', upstreamId: 'msg_old', source: 'client-log' }));
    await log.prune();
    await log.setRetention(REPLAY_RETENTION_DAYS);
    const newProxy = log.append(event(old - 2, { sessionId: 'claude:s:agent:new', upstreamId: null }))!;
    expect(newProxy.id).toBe(oldProxy.id);
    expect(log.append(event(old - 2, { sessionId: 'claude:s:agent:new', upstreamId: null, source: 'client-log' }))?.id).toBe(oldProxy.id);
    expect(report('claude:s:agent:new')).toMatchObject({
      status: 'complete',
      expired: { requests: 0, costUsd: 0, sessions: [] },
      total: { requests: 1 },
    });
    expect(report('claude:s:agent:old')).toMatchObject({ status: 'expired', expired: { requests: 1 }, total: null });
  });

  it('does not deduplicate expired identities from different pairs sharing a recycled row ID across sibling subagents', async () => {
    await log.prune();
    const old = (RETENTION_DAYS + 5) * DAY_MINUTES;
    const exactProxy = event(old, { sessionId: 'claude:s:agent:a', upstreamId: 'msg_1', effectiveModel: 'claude-fable-5-2' });
    const p1 = log.append(exactProxy)!;
    log.append(event(old, { sessionId: 'claude:s:agent:b', upstreamId: 'msg_1', source: 'client-log', effectiveModel: 'claude-fable-5-2' }));
    await log.prune();
    const p2 = log.append(event(old - 2, { sessionId: 'claude:s:agent:b', upstreamId: null, effectiveModel: 'claude-opus-5-5' }))!;
    expect(p2.id).toBe(p1.id);
    const fallbackClient = event(old - 2, { sessionId: 'claude:s:agent:a', upstreamId: null, source: 'client-log', effectiveModel: 'claude-opus-5-5' });
    expect(log.append(fallbackClient)?.id).toBe(p1.id);
    await log.prune();
    const r = report('claude:s:agent:a');
    expect(r).toMatchObject({ status: 'expired', expired: { requests: 2 }, total: null });
    expect(r.expired.costUsd).toBeCloseTo(cost(exactProxy) + cost(fallbackClient), 8);
  });

  it('resolves a uniquely forced fallback pairing across overlapping timestamps on a recycled row ID', async () => {
    await log.prune();
    const cutoff = (RETENTION_DAYS + 5) * DAY_MINUTES;
    const oldProxy = log.append(event(cutoff + 1, { sessionId: 'claude:s:agent:old', upstreamId: null }))!;
    log.append(event(cutoff, { sessionId: 'claude:s:agent:old', upstreamId: null, source: 'client-log' }));
    await log.prune();
    await log.setRetention(REPLAY_RETENTION_DAYS);
    const newProxy = log.append(event(cutoff - 3, { sessionId: 'claude:s:agent:new', upstreamId: null }))!;
    expect(newProxy.id).toBe(oldProxy.id);
    expect(log.append(event(cutoff - 7, { sessionId: 'claude:s:agent:new', upstreamId: null, source: 'client-log' }))?.id).toBe(oldProxy.id);
    expect(report('claude:s:agent:new')).toMatchObject({
      status: 'complete',
      expired: { requests: 0, costUsd: 0, sessions: [] },
      total: { requests: 1 },
    });
    expect(report('claude:s:agent:old')).toMatchObject({ status: 'expired', expired: { requests: 1 }, total: null });
  });

  it('fails closed when two fallback pairs on a recycled row ID are genuinely interchangeable', async () => {
    await log.prune();
    const cutoff = (RETENTION_DAYS + 5) * DAY_MINUTES;
    const oldProxy = log.append(event(cutoff + 1, { sessionId: 'claude:s:agent:old', upstreamId: null }))!;
    log.append(event(cutoff, { sessionId: 'claude:s:agent:old', upstreamId: null, source: 'client-log' }));
    await log.prune();
    await log.setRetention(REPLAY_RETENTION_DAYS);
    const newProxy = log.append(event(cutoff - 1, { sessionId: 'claude:s:agent:new', upstreamId: null }))!;
    expect(newProxy.id).toBe(oldProxy.id);
    expect(log.append(event(cutoff - 2, { sessionId: 'claude:s:agent:new', upstreamId: null, source: 'client-log' }))?.id).toBe(oldProxy.id);
    expect(report('claude:s:agent:new')).toMatchObject({ status: 'expired', total: null });
  });

  // SQLite's legacy matcher rounds `.000600` to `.001`, one tolerance from the client log; the replay must keep that edge to force the pairing.
  it('keeps a pruned legacy pair on the sub-millisecond tolerance edge apart from a retained sibling pair on its row ID', async () => {
    await log.prune();
    const second = Math.floor((now - (RETENTION_DAYS + 5) * DAY_MINUTES * 60_000) / 1000) * 1000;
    const at = (offsetMs: number, fraction: string) => `${new Date(second + offsetMs).toISOString().slice(0, 19)}.${fraction}Z`;
    const oldProxy = log.append(event(0, { at: at(0, '000600'), upstreamId: null }))!;
    log.append(event(0, { at: at(1000, '000'), sessionId: 'claude:other', upstreamId: 'msg_boundary', inputTokens: 3000 }));
    const oldClient = event(0, { at: at(USAGE_MATCH_TOLERANCE_MS, '001'), sessionId: 'claude:s1', upstreamId: null, source: 'client-log' });
    log.append(oldClient);
    await log.prune();
    await log.setRetention(REPLAY_RETENTION_DAYS);
    // The sibling client log is within tolerance of both proxies; the sibling proxy is beyond it from the old client log.
    const sibling = { sessionId: 'claude:s1:agent:new', upstreamId: null };
    expect(log.append(event(0, { ...sibling, at: at(-60_000, '000') }))?.id).toBe(oldProxy.id);
    expect(log.append(event(0, { ...sibling, at: at(60_000, '000'), source: 'client-log' }))?.id).toBe(oldProxy.id);
    const r = report('claude:s1');
    expect(r).toMatchObject({ status: 'expired', expired: { requests: 1, sessions: ['claude:s1'] }, total: null });
    expect(r.expired.costUsd).toBeCloseTo(cost(oldClient), 8);
  });

  it('rejects malformed queries', () => {
    expect(log.sessionUsage({ sessions: [] })).toBeNull();
    expect(log.sessionUsage({ sessions: [42] })).toBeNull();
    expect(log.sessionUsage({ sessions: Array.from({ length: MAX_SESSION_SET + 1 }, (_, i) => `claude:${i}`) })).toBeNull();
  });

  it('reports cost without a window estimate as unestimated', () => {
    log.append(event(30, { sessionId: 'claude:s1' }));
    const r = report('claude:s1');
    expect(r.quota!.shares).toEqual([]);
    expect(r.quota!.unestimatedCostUsd.fiveHour).toBeCloseTo(r.total!.costUsd);
  });
});

describe('SESSION_USAGE_SQL', () => {
  it('searches an index for every lookup', () => {
    const db = openActivityDb(path.join(dir, `plan-${sequence++}.db`), 'ab'.repeat(32));
    try {
      const plan = (sql: string, ...params: unknown[]) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail).join(' | ');
      const plans = {
        rows: plan(SESSION_USAGE_SQL.rows, '["claude:s1"]'),
        children: plan(SESSION_USAGE_SQL.children, '["claude:s1"]'),
        agents: plan(SESSION_USAGE_SQL.agents, 'claude:s1:agent:', 'claude:s1:agent;'),
        expired: plan(SESSION_USAGE_SQL.expired, '["claude:s1",', '["claude:s1"-'),
        retainedProxy: plan(SESSION_USAGE_SQL.retainedProxy, 1),
        matchedByRow: plan(SESSION_USAGE_SQL.matchedByRow, 1),
      };
      // requests_by_conversation and requests_trace_session both lead with the session; either serves.
      expect(plans.rows).toMatch(/SEARCH requests USING (COVERING )?INDEX/);
      expect(plans.children).toContain('requests_by_parent');
      expect(plans.agents).toMatch(/SEARCH requests USING (COVERING )?INDEX \w+ \(<expr>>\? AND <expr><\?\)/);
      expect(plans.expired).toContain('usage_identity_session');
      expect(plans.expired).toMatch(/SEARCH p USING INDEX usage_identity_by_row \(row_id=\?\)/);
      expect(plans.retainedProxy).toMatch(/SEARCH p USING INDEX usage_identity_by_row \(row_id=\?\)/);
      expect(plans.matchedByRow).toMatch(/SEARCH u USING INDEX usage_identity_by_row \(row_id=\?\)/);
      for (const p of Object.values(plans)) expect(p).not.toMatch(/SCAN (requests|u|r|p)\b/);
    } finally { db.close(); }
  });
});

describe('quotaShares', () => {
  const estimate = (usdPerFull: number) => ({ usdPerFull, medianUsdPerFull: usdPerFull, iqr: [usdPerFull, usdPerFull] as [number, number], intervals: 3, observedPercent: 30, observedUsd: 1, unmatchedIntervals: 0 });
  const window = (windowKey: string, bucket: 'fiveHour' | 'weekly', usdPerFull: number): QuotaWindowSummary =>
    ({ credentialId: 'c', authIndex: 'a', provider: 'claude', planLabel: null, windowKey, bucket, scoped: windowKey.includes('fable'), estimate: estimate(usdPerFull) });

  it('divides each account\'s cost by its binding window and keeps unattributed cost apart', () => {
    const summaries = [window('five_hour', 'fiveHour', 100), window('seven_day', 'weekly', 1000), window('seven_day_fable', 'weekly', 500)];
    const spend = new Map([
      ['opus', { authIndex: 'a', provider: 'claude', model: 'claude-opus-5-5', costUsd: 10 }],
      ['fable', { authIndex: 'a', provider: 'claude', model: 'claude-fable-5-2', costUsd: 5 }],
      ['none', { authIndex: null, provider: 'claude', model: 'claude-opus-5-5', costUsd: 2 }],
    ]);
    const q = quotaShares(summaries, spend);
    expect(q.shares.find((s) => s.windowKey === 'five_hour')).toMatchObject({ costUsd: 15, percent: 15 });
    expect(q.shares.find((s) => s.windowKey === 'seven_day')).toMatchObject({ costUsd: 10, percent: 1 });
    expect(q.shares.find((s) => s.windowKey === 'seven_day_fable')).toMatchObject({ costUsd: 5, percent: 1 });
    expect(q.unestimatedCostUsd).toEqual({ fiveHour: 2, weekly: 2 });
  });
});
