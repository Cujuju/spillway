import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbFile, secrets, localDay, activityLog, event, storedCount, daysAgo } from './activityLog.fixture';

// Fixtures and queries read the clock separately, so keep both on one local day.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 24, 12));
});
afterEach(() => vi.useRealTimers());

describe('client-log accounting', () => {
  beforeEach(() => activityLog.clear());
  it('reconciles either arrival order, including after retention and restart', async () => {
    const at = daysAgo(40);
    const imported = event(at, { requestId: 'local', source: 'client-log', upstreamId: 'msg_merge', authIndex: null, sessionId: 'claude:s' });
    const proxy = event(at, { requestId: 'proxy', upstreamId: 'msg_merge', sessionId: 'claude:s' });
    activityLog.append(imported);
    await activityLog.prune();
    activityLog.close();
    activityLog.append(proxy);
    activityLog.append(imported);
    expect(activityLog.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(1);
    expect(activityLog.totalsList().find((t) => t.source !== 'client-log')?.requests).toBe(1);
    activityLog.clear();
    activityLog.append(proxy);
    activityLog.append(imported);
    expect(activityLog.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(1);
  });
  const detailSum = () => activityLog.totalsList().reduce((n, t) => ({ requests: n.requests + t.detailRequests, thinking: n.thinking + t.thinkingTokens, fast: n.fast + t.fastRequests }), { requests: 0, thinking: 0, fast: 0 });
  it('counts the detail of a superseded client-log request once', () => {
    const at = daysAgo(0);
    activityLog.append(event(at, { requestId: 'local', source: 'client-log', upstreamId: 'msg_d', authIndex: null, sessionId: 'claude:s', thinkingTokens: 3, tier: 'fast' }));
    activityLog.append(event(at, { requestId: 'proxy', upstreamId: 'msg_d', sessionId: 'claude:s', thinkingTokens: 3, tier: 'fast' }));
    expect(detailSum()).toEqual({ requests: 1, thinking: 3, fast: 1 });
  });
  it('subtracts no detail for a request counted before totals kept it', async () => {
    const at = daysAgo(0);
    activityLog.append(event(at, { requestId: 'local', source: 'client-log', upstreamId: 'msg_l', authIndex: null, sessionId: 'claude:s', thinkingTokens: 3, tier: 'fast' }));
    activityLog.close();
    const { openActivityDb } = await import('./activityDb');
    const db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      // As recorded before #155: no detail in the identity or its total.
      db.exec("UPDATE usage_identities SET event = json_remove(event, '$.detail', '$.thinkingTokens')");
      db.exec("UPDATE activity_totals SET total = json_remove(total, '$.detailRequests', '$.detailCostUsd', '$.thinkingTokens', '$.thinkingOutputTokens', '$.fastRequests', '$.fastCostUsd')");
    } finally { db.close(); }
    activityLog.append(event(at, { requestId: 'proxy', upstreamId: 'msg_l', sessionId: 'claude:s', thinkingTokens: 3, tier: 'fast' }));
    expect(detailSum()).toEqual({ requests: 1, thinking: 3, fast: 1 });
  });
  it('filters requests, summaries, buckets and totals by source consistently', () => {
    activityLog.append(event(daysAgo(0), { requestId: 'proxy' }));
    activityLog.append(event(daysAgo(0), { requestId: 'direct', source: 'client-log', authIndex: null }));
    const scope = { accounts: null, clients: null, source: 'proxy' as const };
    expect(activityLog.daySummaries(scope)[0]?.requests).toBe(1);
    expect(activityLog.day(localDay(Date.now()), false, scope)).toHaveLength(1);
    expect(activityLog.page({ day: null, before: null, failedOnly: false, scope }).events).toHaveLength(1);
    expect(activityLog.buckets(1).filter((b) => b.source === 'proxy')[0]?.requests).toBe(1);
    expect(activityLog.totalsList().filter((b) => b.source === 'client-log')[0]?.requests).toBe(1);
  });
});

it('keeps the appends around a failed one when they commit together', () => {
  activityLog.clear();
  const at = daysAgo(0);
  activityLog.appendTogether(() => {
    activityLog.append(event(at, { requestId: 'first' }));
    expect(() => activityLog.append(event(at, { requestId: 'bad', latencyMs: 1n as never }))).toThrow();
    activityLog.append(event(at, { requestId: 'last' }));
  });
  expect(storedCount()).toBe(2);
  expect(activityLog.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(2);
});

it('forgets appends whose shared commit failed, so a retry counts them once', () => {
  activityLog.clear();
  const at = daysAgo(0);
  const events = ['a', 'b'].map((requestId, i) => event(at, { requestId, sessionId: 'claude:s', authIndex: `account-${i}` }));
  expect(() => activityLog.appendTogether(() => { for (const e of events) activityLog.append(e); throw new Error('disk full'); })).toThrow('disk full');
  expect(storedCount()).toBe(0);
  expect(activityLog.totalsList()).toEqual([]);
  const stored = activityLog.appendTogether(() => events.map((e) => activityLog.append(e)));
  expect(stored.map((e) => e?.movedFrom)).toEqual([null, 'account-0']);
  expect(activityLog.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(2);
});

it('does not delete a newer request when SQLite reuses a pruned imported row id', async () => {
  activityLog.clear();
  const old = event(daysAgo(40), { requestId: 'local-reused', source: 'client-log', upstreamId: 'msg_reused', authIndex: null });
  activityLog.append(old);
  await activityLog.prune();
  activityLog.append(event(daysAgo(0), { requestId: 'new-proxy' }));
  activityLog.append(event(daysAgo(40), { requestId: 'old-proxy', upstreamId: 'msg_reused' }));
  expect(activityLog.day(localDay(Date.now())).map((e) => e.requestId)).toContain('new-proxy');
  expect(activityLog.totalsList().reduce((n, t) => n + t.requests, 0)).toBe(2);
});

it('returns the original account move when a committed proxy append is replayed after reopening', () => {
  activityLog.clear();
  const at = new Date();
  activityLog.append(event(at, { requestId: 'first-account', sessionId: 'claude:replay', authIndex: 'a1' }));
  const moved = event(at, { requestId: 'moved-account', sessionId: 'claude:replay', authIndex: 'a2' });
  const stored = activityLog.append(moved);
  expect(stored?.movedFrom).toBe('a1');
  activityLog.close();
  expect(activityLog.append(moved)).toEqual(stored);
  expect(activityLog.daySummaries().reduce((n, row) => n + row.requests, 0)).toBe(2);
});

it('proxy replay after pruning and row-ID reuse returns no unrelated row', async () => {
  activityLog.clear();
  const old = event(daysAgo(40), { requestId: 'old' });
  activityLog.append(old);
  await activityLog.prune();
  const fresh = activityLog.append(event(daysAgo(0), { requestId: 'new' }));
  expect(fresh?.id).toBe(1);
  const totals = activityLog.totalsList();
  expect(activityLog.append(old)).toBeNull();
  expect(activityLog.totalsList()).toEqual(totals);
  expect(storedCount()).toBe(1);
});
