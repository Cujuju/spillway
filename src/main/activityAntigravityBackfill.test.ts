import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { dbFile, secrets, localDay, activityLog, event, storedCount, daysAgo, retention } from './activityLog.fixture';
import { CONVERSATION_STEPS, TRANSCRIPT_LINES, writeConversationDb } from './antigravityConversation.fixture';
import { importClientFile, type ImportSink } from './clientLogImport';

/** A transcript row as imported before agy's database was read: no thinking, no timing. */
const agy = (at: Date, patch: Parameters<typeof event>[1] = {}) => event(at, {
  requestId: 'client-log:antigravity:step', source: 'client-log', provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high',
  authIndex: null, sessionId: 'agy:conv', latencyMs: null, ttftMs: null, thinkingTokens: null, outputTokens: 50, ...patch,
});
const CENTURY_DAYS = 36_525;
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

  it('fills the identity and totals after retention dropped the request row', async () => {
    const at = daysAgo(40);
    activityLog.append(agy(at));
    await activityLog.prune();
    activityLog.append(agy(at, enriched));
    activityLog.append(agy(at, enriched));
    expect(sums()).toMatchObject({ requests: 1, thinking: 20, latencyCount: 0 });
  });

  it('re-reads lines imported while the database was unreadable into the same rows, counted once (#533)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'spillway-agy-store-'));
    const sink: ImportSink = { checkpoint: (f) => activityLog.checkpoint(f), importBatch: (f, s, events) => activityLog.importBatch(f, s, events) };
    const keptDays = retention.days;
    // The fixture conversation is dated; keep it inside retention for a century of test runs.
    retention.days = CENTURY_DAYS;
    const conversation = async (id: string, readable: boolean) => {
      const logs = path.join(root, 'antigravity-acp', 'brain', id, '.system_generated', 'logs');
      const db = path.join(root, 'antigravity-acp', 'conversations', `${id}.db`);
      await mkdir(logs, { recursive: true });
      await mkdir(path.dirname(db), { recursive: true });
      const transcript = path.join(logs, 'transcript.jsonl');
      await writeFile(transcript, TRANSCRIPT_LINES.map((l) => JSON.stringify(l) + '\n').join(''));
      if (readable) writeConversationDb(db, CONVERSATION_STEPS); else await writeFile(db, 'not a database');
      return { transcript, db };
    };
    const lineTimes = new Set(TRANSCRIPT_LINES.map((l) => l.created_at));
    const rows = () => [...new Set([...lineTimes].map((at) => localDay(Date.parse(at))))]
      .flatMap((day) => activityLog.day(day, false)).filter((r) => lineTimes.has(r.at));
    try {
      await importClientFile((await conversation('clean', true)).transcript, 'antigravity', sink);
      const clean = sums();
      activityLog.clear();
      const late = await conversation('late', false);
      await importClientFile(late.transcript, 'antigravity', sink);
      expect(sums()).toMatchObject({ requests: 3, thinking: 0, latencyCount: 0 });
      const ids = rows().map((r) => r.id).sort();
      expect(ids).toHaveLength(3);
      await rm(late.db);
      writeConversationDb(late.db, CONVERSATION_STEPS);
      await importClientFile(late.transcript, 'antigravity', sink);
      expect(sums()).toEqual(clean);
      expect(rows().map((r) => r.id).sort()).toEqual(ids);
      await rm(late.db);
      writeConversationDb(late.db, CONVERSATION_STEPS);
      await importClientFile(late.transcript, 'antigravity', sink);
      expect(sums()).toEqual(clean);
    } finally { retention.days = keptDays; await rm(root, { recursive: true, force: true }); }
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
      db.exec("DELETE FROM meta WHERE key = 'antigravity-conversation-db-backfill-v2'");
      db.exec(`INSERT OR REPLACE INTO client_log_checkpoints VALUES ('/agy/brain/c/.system_generated/logs/transcript.jsonl', '{}'), ('/claude/projects/p/s.jsonl', '{}')`);
    } finally { db.close(); }
    db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      expect((db.prepare('SELECT path FROM client_log_checkpoints').all() as { path: string }[]).map((r) => r.path)).toEqual(['/claude/projects/p/s.jsonl']);
    } finally { db.exec('DELETE FROM client_log_checkpoints'); db.close(); }
  });
});
