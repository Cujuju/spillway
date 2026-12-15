import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { EVERY_REQUEST } from '@shared/activityScope';
import { dir, dbFile, legacyDir, secrets, localDay, activityLog, event, storedCount, summary, daysAgo } from './activityLog.fixture';

describe('legacy file import', () => {
  it('imports day files and totals once, in order, then deletes them', () => {
    activityLog.close();
    for (const f of readdirSync(dir)) if (f.startsWith('activity.db')) rmSync(path.join(dir, f));
    mkdirSync(legacyDir, { recursive: true });
    const { cacheWriteTokens: _, ...beforeCacheWrites } = event(new Date(2026, 0, 2, 9), { requestId: 'a' });
    writeFileSync(path.join(legacyDir, '2026-01-02.jsonl'), `${JSON.stringify(beforeCacheWrites)}\nnot json\n${JSON.stringify(event(new Date(2026, 0, 2, 10), { requestId: 'b' }))}\n`);
    writeFileSync(path.join(legacyDir, '2026-01-03.jsonl'), `${JSON.stringify(event(new Date(2026, 0, 3, 9), { requestId: 'c', failed: true }))}\n`);
    writeFileSync(path.join(legacyDir, 'daily-totals.json'), JSON.stringify([{ day: '2026-01-02', provider: 'claude', authIndex: 'a1', model: 'opus', requests: 2 }]));

    const page = activityLog.page({ day: null, failedOnly: false, scope: EVERY_REQUEST, before: null });
    expect(page.events.map((e) => e.requestId)).toEqual(['c', 'b', 'a']);
    expect(page.events.at(-1)?.cacheWriteTokens).toBe(0);
    expect(summary('2026-01-03')).toMatchObject({ requests: 1, failed: 1 });
    expect(activityLog.totalsList()).toEqual([expect.objectContaining({ day: '2026-01-02', requests: 2, costUsd: expect.any(Number) })]);
    expect(existsSync(legacyDir)).toBe(false);

    // Files an older version writes after the import are deleted without a second import.
    activityLog.close();
    mkdirSync(legacyDir);
    writeFileSync(path.join(legacyDir, '2026-01-04.jsonl'), `${JSON.stringify(event(new Date(2026, 0, 4, 9)))}\n`);
    expect(storedCount()).toBe(3);
    expect(existsSync(legacyDir)).toBe(false);
  });
});

describe('Antigravity migration, account backfill, covering indexes and WAL reader', () => {
  beforeEach(() => activityLog.clear());

  it('reads ClickHouse session minima from the covering trace index for both passes', async () => {
    const { openActivityDb } = await import('./activityDb');
    const { clickhouseSessionsQuery } = await import('./activityStore');
    const cutoff = daysAgo(1).getTime();
    const first = daysAgo(2);
    const firstActive = daysAgo(1, 9);
    const beforeCutoff = daysAgo(3);
    activityLog.append(event(daysAgo(0), { sessionId: 'spanning' }));
    activityLog.append(event(first, { sessionId: 'spanning' }));
    activityLog.append(event(firstActive, { sessionId: 'spanning' }));
    activityLog.append(event(beforeCutoff, { sessionId: 'before' }));
    activityLog.append(event(daysAgo(1)));

    expect(activityLog.clickhouseSessions(cutoff)).toEqual([{ sessionId: 'spanning', at: firstActive.toISOString() }]);
    expect(activityLog.clickhouseSessions(null)).toEqual([
      { sessionId: 'before', at: beforeCutoff.toISOString() },
      { sessionId: 'spanning', at: first.toISOString() },
    ]);

    activityLog.close();
    const db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      for (const sinceMs of [cutoff, null]) {
        const { sql, args } = clickhouseSessionsQuery(sinceMs);
        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join('\n');
        expect(plan).toContain('USING COVERING INDEX requests_trace_session');
        expect(plan).not.toMatch(/USING INDEX requests_trace_session|SCAN requests$/m);
        if (sinceMs !== null) expect(plan).toContain('USING COVERING INDEX requests_by_day');
      }
    } finally { db.close(); }
  });

  it('migrates pre-existing Antigravity effort suffixes in requests, identities and totals once on open', async () => {
    const { openActivityDb } = await import('./activityDb');
    const at = daysAgo(0);
    activityLog.append(event(at, {
      requestId: 'ag-legacy', source: 'client-log', provider: 'antigravity', client: 'antigravity-acp',
      model: 'gemini-4-neon-high', reasoningEffort: null, authIndex: null,
      inputTokens: 100_000, cachedTokens: 50_000, cacheWriteTokens: 0, outputTokens: 10_000,
    }));
    expect(activityLog.totalsList()[0]).toMatchObject({ model: 'gemini-4-neon-high', unpricedRequests: 1, costUsd: 0 });
    activityLog.close();
    const db = openActivityDb(dbFile, secrets.databaseKey);
    db.prepare("DELETE FROM meta WHERE key = 'antigravity-effort-normalized-v1'").run();
    db.close();
    const rows = activityLog.day(localDay(at.getTime()));
    expect(rows[0]).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high' });
    const totals = activityLog.totalsList();
    expect(totals).toHaveLength(1);
    expect(totals[0]).toMatchObject({ model: 'gemini-4-neon', reasoningEffort: 'high', unpricedRequests: 0 });
    expect(totals[0]!.costUsd).toBeGreaterThan(0);
  });

  it('backfills authIndex on existing local Antigravity sessions and totals once matching credentials arrive', async () => {
    const agDir = mkdtempSync(path.join(tmpdir(), 'spillway-ag-backfill-'));
    try {
      const logDir = path.join(agDir, 'antigravity-acp', 'brain', 'sess-1', '.system_generated', 'logs');
      mkdirSync(logDir, { recursive: true });
      const transcript = path.join(logDir, 'transcript.jsonl');
      writeFileSync(path.join(agDir, 'antigravity-acp', 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'owner@example.com' }));
      const at = daysAgo(0);
      const unattributed = { source: 'client-log', provider: 'antigravity', client: 'antigravity-acp', model: 'gemini-4-neon', reasoningEffort: 'high', authIndex: null } as const;
      activityLog.importBatch(transcript, 'done', [
        event(at, { ...unattributed, requestId: 'ag-unattributed', sessionId: 'agy:sess-1', inputTokens: 100_000, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 10_000 }),
        // Its compaction checkpoint, a child session of the conversation, shares the conversation's login.
        event(at, { ...unattributed, requestId: 'ag-checkpoint', sessionId: 'agy:sess-1:agent:checkpoint', parentSessionId: 'agy:sess-1', sessionKind: 'compaction', outputTokens: 7 }),
      ]);
      expect(activityLog.day(localDay(at.getTime())).map((e) => e.authIndex)).toEqual([null, null]);
      expect(await activityLog.setAccountMap({ 'antigravity:owner@example.com': 'cred-ag-9' })).toBe(true);
      expect(activityLog.day(localDay(at.getTime())).map((e) => e.authIndex)).toEqual(['cred-ag-9', 'cred-ag-9']);
      expect(activityLog.totalsList()).toEqual([expect.objectContaining({ authIndex: 'cred-ag-9', requests: 2 })]);
      // Idempotent once attributed.
      expect(await activityLog.setAccountMap({ 'antigravity:owner@example.com': 'cred-ag-9' })).toBe(false);
    } finally { rmSync(agDir, { recursive: true, force: true }); }
  });

  it('persists account_links without raw emails, exports them once under requests, and clears stamping when a slot becomes ambiguous', async () => {
    const { DEFAULT_CLICKHOUSE_CONFIG } = await import('@shared/clickhouse');
    const { API_KEY_ACCOUNT, planAccounts } = await import('./planAccounts');
    activityLog.clickhouseConfigure({ ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, endpoint: 'http://127.0.0.1:8123' });
    activityLog.clickhousePrepare();
    const links = planAccounts([
      { id: 'claude-owner@example.com.json', provider: 'claude', authIndex: 'sub-auth', email: 'owner@example.com', apiKey: null },
      { id: 'claude-key', provider: 'claude', authIndex: 'key-auth', email: null, apiKey: { masked: 'sk-***', success: 0, failed: 0 } },
    ]);
    await activityLog.setAccountMap({ 'claude:owner@example.com': 'sub-auth' }, links);
    const firstBatch = activityLog.clickhousePrepare()!;
    expect(firstBatch.facts).not.toContain('owner@example.com');
    const exportedLinks = firstBatch.facts.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(exportedLinks.map((r) => r.kind)).toEqual(['account-link', 'account-link']);
    activityLog.clickhouseAcknowledge(firstBatch.token, firstBatch.destination);

    // Repeating unchanged links queues nothing new.
    await activityLog.setAccountMap({ 'claude:owner@example.com': 'sub-auth' }, links);
    expect(activityLog.clickhouseStatus().queued).toBe(0);

    // Appended requests carry the stamped accountKey (digest or 'api-key').
    const at = daysAgo(0);
    const subReq = activityLog.append(event(at, { requestId: 'stamped-sub', provider: 'claude', authIndex: 'sub-auth' }));
    const keyReq = activityLog.append(event(at, { requestId: 'stamped-key', provider: 'claude', authIndex: 'key-auth' }));
    expect(subReq?.accountKey).toBe(links['claude-owner@example.com.json']!.key);
    expect(keyReq?.accountKey).toBe(API_KEY_ACCOUNT);

    // Once a slot becomes ambiguous (planAccounts returns {}), new requests must not be stamped with stale history.
    await activityLog.setAccountMap({}, {});
    const afterAmbiguous = activityLog.append(event(at, { requestId: 'unstamped-after-ambiguous', provider: 'claude', authIndex: 'sub-auth' }));
    expect(afterAmbiguous?.accountKey).toBeUndefined();
  });

  it('serves live WAL updates from a concurrent readonly ActivityLog connection', async () => {
    const { ActivityLog } = await import('./activityStore');
    const at = daysAgo(0);
    activityLog.append(event(at, { requestId: 'w1', model: 'claude-opus-5-5' }));
    const reader = new ActivityLog({ activityDb: dbFile, legacyActivityDir: legacyDir, databaseKey: secrets.databaseKey, retentionDays: 30, readonly: true });
    try {
      expect(reader.daySummaries()[0]?.requests).toBe(1);
      expect(reader.totalsList()[0]?.requests).toBe(1);
      activityLog.append(event(at, { requestId: 'w2', model: 'claude-opus-5-5' }));
      expect(reader.daySummaries()[0]?.requests).toBe(2);
      expect(reader.totalsList()[0]?.requests).toBe(2);
      expect(reader.page({ day: localDay(at.getTime()), failedOnly: false, scope: EVERY_REQUEST, before: null }).events).toHaveLength(2);
    } finally { reader.close(); }
  });
});

describe('all-days proxy pages and Antigravity attribution read through indexes', () => {
  beforeEach(() => activityLog.clear());

  it('pages proxy requests newest-first from the proxy index without sorting them', async () => {
    const { openActivityDb, PROXY_PAGE_INDEX } = await import('./activityDb');
    const { requestPage } = await import('./activityRequestReads');
    const { queryPlan, traceActivitySql } = await import('./activitySql.fixture');
    activityLog.append(event(daysAgo(0, 9), { requestId: 'p1' }));
    activityLog.append(event(daysAgo(0, 10), { requestId: 'p2', failed: true }));
    // Recorded last on an earlier day: pages follow recording order.
    activityLog.append(event(daysAgo(2), { requestId: 'p3' }));
    activityLog.importBatch(path.join(dir, 'client.jsonl'), 'done', [event(daysAgo(0, 11), { requestId: 'c1', source: 'client-log' })]);
    const scope = { ...EVERY_REQUEST, source: 'proxy' as const };
    const ids = (failedOnly: boolean) => activityLog.page({ day: null, failedOnly, scope, before: null }).events.map((e) => e.requestId);
    expect(ids(false)).toEqual(['p3', 'p2', 'p1']);
    expect(ids(true)).toEqual(['p2']);

    activityLog.close();
    const db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      for (const failedOnly of [false, true]) for (const before of [null, Number.MAX_SAFE_INTEGER]) {
        const { reads } = traceActivitySql(db, secrets.databaseKey, (traced) => { requestPage(() => traced, { day: null, failedOnly, scope, before }); });
        const plan = queryPlan(db, reads.find((sql) => sql.includes('FROM requests'))!).join('\n');
        expect(plan).toContain(`USING INDEX ${PROXY_PAGE_INDEX}`);
        expect(plan).not.toContain('TEMP B-TREE');
      }
    } finally { db.close(); }
  });

  it('finds unattributed Antigravity requests without scanning every request', async () => {
    const { openActivityDb } = await import('./activityDb');
    const { relinkAntigravityAccounts, unattributedAntigravityCheckpoints } = await import('./activityRelink');
    const { queryPlan, traceActivitySql } = await import('./activitySql.fixture');
    activityLog.append(event(daysAgo(0)));
    activityLog.close();
    const db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      const { reads } = traceActivitySql(db, secrets.databaseKey, (traced) => {
        unattributedAntigravityCheckpoints(traced);
        relinkAntigravityAccounts(traced, new Map([['agy:session', 'cred-ag']]), () => 0);
      });
      const requestReads = reads.filter((sql) => /\bFROM requests\b/.test(sql));
      expect(requestReads).toHaveLength(2);
      for (const sql of requestReads) expect(queryPlan(db, sql).join('\n')).toContain('USING INDEX requests_by_account');
    } finally { db.close(); }
  });
});
