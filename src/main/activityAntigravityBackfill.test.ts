import { beforeEach, describe, expect, it } from 'vitest';
import { dbFile, secrets, localDay, activityLog, event, storedCount, daysAgo } from './activityLog.fixture';

/** A transcript row as imported before agy's database was read: no thinking, no timing. */
const agy = (at: Date, patch: Parameters<typeof event>[1] = {}) => event(at, {
  requestId: 'client-log:antigravity:step', source: 'client-log', provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high',
  authIndex: null, sessionId: 'agy:conv', latencyMs: null, ttftMs: null, thinkingTokens: null, outputTokens: 50, ...patch,
});
const enriched = { thinkingTokens: 20, latencyMs: 3000, ttftMs: 1000, workspace: 'file:///E:/work/repo' };
const sums = () => activityLog.totalsList().reduce((n, t) => ({
  requests: n.requests + t.requests, thinking: n.thinking + t.thinkingTokens, thinkingOutput: n.thinkingOutput + t.thinkingOutputTokens,
  latencyCount: n.latencyCount + t.latencyCount, latencySumMs: n.latencySumMs + t.latencySumMs, ttftCount: n.ttftCount + t.ttftCount,
}), { requests: 0, thinking: 0, thinkingOutput: 0, latencyCount: 0, latencySumMs: 0, ttftCount: 0 });

describe('Antigravity conversation-database backfill', () => {
  beforeEach(() => activityLog.clear());

  it('fills thinking, timing and workspace onto the existing row, and thinking into its totals, once', () => {
    const at = daysAgo(0);
    activityLog.append(agy(at));
    activityLog.append(agy(at, enriched));
    activityLog.append(agy(at, enriched));
    expect(storedCount()).toBe(1);
    // Aggregated timing is proxy-only; agy's timing stays on the row.
    expect(sums()).toEqual({ requests: 1, thinking: 20, thinkingOutput: 50, latencyCount: 0, latencySumMs: 0, ttftCount: 0 });
    expect(activityLog.day(localDay(at.getTime()), false)[0]).toMatchObject(enriched);
  });

  it('fills the identity and totals after retention dropped the request row', () => {
    const at = daysAgo(40);
    activityLog.append(agy(at));
    activityLog.prune();
    activityLog.append(agy(at, enriched));
    activityLog.append(agy(at, enriched));
    expect(sums()).toMatchObject({ requests: 1, thinking: 20, latencyCount: 0 });
  });

  it('moves a placeholder model row to the model its code names, with its price', () => {
    const at = daysAgo(0);
    activityLog.append(agy(at, { model: 'MODEL_PLACEHOLDER_M532', reasoningEffort: null }));
    activityLog.append(agy(at, { ...enriched }));
    const live = activityLog.totalsList().filter((t) => t.requests > 0);
    expect(live).toEqual([expect.objectContaining({ model: 'gemini-4-neon', reasoningEffort: 'high', requests: 1, unpricedRequests: 0 })]);
    expect(live[0]!.costUsd).toBeGreaterThan(0);
    expect(activityLog.day(localDay(at.getTime()), false)[0]).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' });
  });

  it('never fills a matched client-log identity: its proxy twin is the counted row', () => {
    const at = daysAgo(0);
    activityLog.append(event(at, { requestId: 'proxy', provider: 'antigravity', model: 'gemini-4-neon', upstreamId: 'resp-1', sessionId: 'agy:conv', thinkingTokens: null, outputTokens: 50 }));
    activityLog.append(agy(at, { upstreamId: 'resp-1' }));
    activityLog.append(agy(at, { upstreamId: 'resp-1', ...enriched }));
    expect(sums()).toMatchObject({ requests: 1, thinking: 0 });
  });

  it('moves legacy checkpoint sessions to the :agent: child form on requests and identities', async () => {
    const at = daysAgo(0);
    activityLog.append(agy(at, { requestId: 'client-log:antigravity:cp', sessionId: 'agy:conv:checkpoint', parentSessionId: 'agy:conv', sessionKind: 'compaction' }));
    activityLog.append(agy(at, { requestId: 'client-log:antigravity:main' }));
    activityLog.close();
    const { openActivityDb } = await import('./activityDb');
    let db = openActivityDb(dbFile, secrets.databaseKey);
    try { db.exec("DELETE FROM meta WHERE key = 'antigravity-checkpoint-agent-sessions-v1'"); } finally { db.close(); }
    db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      const sessions = (sql: string) => (db.prepare(sql).all() as { s: string }[]).map((r) => r.s).sort();
      expect(sessions("SELECT json_extract(event, '$.sessionId') AS s FROM requests")).toEqual(['agy:conv', 'agy:conv:agent:checkpoint']);
      expect(sessions("SELECT json_extract(event, '$.sessionId') AS s FROM usage_identities")).toEqual(['agy:conv', 'agy:conv:agent:checkpoint']);
      // Both share the conversation's fallback session once the child form normalizes.
      expect(sessions("SELECT json_extract(fallback_key, '$[0]') AS s FROM usage_identities")).toEqual(['agy:conv', 'agy:conv']);
    } finally { db.close(); }
  });

  it('clears client-log timing from totals and identities once, keeping proxy timing and the row', async () => {
    const at = daysAgo(0);
    activityLog.append(agy(at, enriched));
    activityLog.append(event(at, { requestId: 'proxy-timed', latencyMs: 800, ttftMs: 200 }));
    activityLog.close();
    const { openActivityDb } = await import('./activityDb');
    const timing = "'$.latencyCount', 1, '$.latencySumMs', 3000, '$.ttftCount', 1, '$.ttftSumMs', 1000";
    let db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      // What the import before this contract stored.
      db.exec(`UPDATE activity_totals SET total = json_set(total, ${timing}) WHERE json_extract(total, '$.source') = 'client-log';
        UPDATE usage_identities SET event = json_set(event, ${timing}) WHERE source = 'client-log';
        DELETE FROM meta WHERE key = 'client-log-timing-cleared-v1';`);
    } finally { db.close(); }
    db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      expect(db.prepare("SELECT json_extract(event, '$.latencyCount') AS n FROM usage_identities WHERE source = 'client-log'").get()).toEqual({ n: 0 });
    } finally { db.close(); }
    expect(sums()).toMatchObject({ requests: 2, latencyCount: 1, latencySumMs: 800, ttftCount: 1 });
    // A later re-read moves nothing negative.
    activityLog.append(agy(at, { ...enriched, thinkingTokens: null }));
    expect(sums()).toMatchObject({ requests: 2, latencyCount: 1, latencySumMs: 800 });
    expect(activityLog.day(localDay(at.getTime()), false).find((e) => e.source === 'client-log')).toMatchObject({ latencyMs: 3000, ttftMs: 1000 });
  });

  it('re-reads Antigravity transcripts once from the start after upgrading', async () => {
    activityLog.close();
    const { openActivityDb } = await import('./activityDb');
    let db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      db.exec("DELETE FROM meta WHERE key = 'antigravity-conversation-db-backfill-v1'");
      db.exec(`INSERT OR REPLACE INTO client_log_checkpoints VALUES ('/agy/brain/c/.system_generated/logs/transcript.jsonl', '{}'), ('/claude/projects/p/s.jsonl', '{}')`);
    } finally { db.close(); }
    db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      expect((db.prepare('SELECT path FROM client_log_checkpoints').all() as { path: string }[]).map((r) => r.path)).toEqual(['/claude/projects/p/s.jsonl']);
    } finally { db.exec('DELETE FROM client_log_checkpoints'); db.close(); }
  });
});
