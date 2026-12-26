import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
        expect(plan).toContain(`USING INDEX ${failedOnly ? 'requests_failed' : PROXY_PAGE_INDEX}`);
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

  it('pages account, client and effort scopes across days in id order without temp B-trees', async () => {
    const { ACTIVITY_PAGE_SIZE } = await import('@shared/types');
    const { openActivityDb, PROXY_PAGE_INDEX } = await import('./activityDb');
    const { requestDaySummaries, requestPage } = await import('./activityRequestReads');
    const { markExpired } = await import('./requestPrune');
    const { queryPlan, traceActivitySql } = await import('./activitySql.fixture');
    const expectedA1: string[] = [];
    const batch = (prefix: string, age: number, count: number, extra: Record<string, unknown> = {}) => {
      const items = Array.from({ length: count }, (_, i) => {
        const requestId = `${prefix}-${i}`;
        if ((extra.authIndex ?? 'a1') === 'a1' && age <= 4) expectedA1.push(requestId);
        return event(daysAgo(age, 1 + (i % 18)), { requestId, authIndex: 'a1', client: 'c1', ...extra });
      });
      activityLog.importEvents(items);
    };
    // Chronological batches across 5 days plus late out-of-order imports on older days.
    batch('expired', 5, 5);
    batch('d4', 4, 10);
    batch('d3', 3, 160, { reasoningEffort: 'high' });
    batch('d2', 2, 200);
    batch('d0', 0, 320);
    batch('late-d3', 3, 5, { reasoningEffort: 'high' });
    batch('late-d2', 2, 15, { reasoningEffort: 'high' });
    batch('late-d0', 0, 10, { failed: true });
    batch('a2', 1, 2, { authIndex: 'a2', client: 'c2', failed: true, reasoningEffort: 'high' });
    expectedA1.reverse();

    activityLog.close();
    const db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      expect(markExpired(db, localDay(daysAgo(4).getTime()))).toBe(true);
      const a1Scope = { accounts: ['a1'], clients: null };
      const p1 = requestPage(() => db, { day: null, failedOnly: false, scope: a1Scope, before: null });
      expect(p1.more).toBe(true);
      expect(p1.events).toHaveLength(ACTIVITY_PAGE_SIZE);
      const p2 = requestPage(() => db, { day: null, failedOnly: false, scope: a1Scope, before: p1.events.at(-1)!.id });
      expect(p2.more).toBe(false);
      expect([...p1.events, ...p2.events].map((e) => e.requestId)).toEqual(expectedA1);
      const multi = requestPage(() => db, { day: null, failedOnly: true, scope: { accounts: ['a1', 'a2'], clients: null }, before: null });
      expect(multi.events).toHaveLength(12);
      expect(multi.events.slice(0, 3).map((e) => e.requestId)).toEqual(['a2-1', 'a2-0', 'late-d0-9']);
      expect(requestDaySummaries(() => db, () => [], { accounts: ['a1', 'a2'], clients: null }).map((s) => [s.day, s.requests, s.failed])).toEqual([
        [localDay(daysAgo(0).getTime()), 330, 10], [localDay(daysAgo(1).getTime()), 2, 2],
        [localDay(daysAgo(2).getTime()), 215, 0], [localDay(daysAgo(3).getTime()), 165, 0], [localDay(daysAgo(4).getTime()), 10, 0],
      ]);
      // Page 1 visits d0, d2 and late-d3 (with id > cutoff) and stops before reading d4's rows.
      const { reads: p1Reads } = traceActivitySql(db, secrets.databaseKey, (traced) => {
        requestPage(() => traced, { day: null, failedOnly: false, scope: a1Scope, before: null });
      });
      const streamReads = p1Reads.filter((sql) => sql.startsWith('SELECT id, event FROM requests'));
      expect(streamReads).toHaveLength(3);
      expect(streamReads.some((sql) => /\bid > \d+/.test(sql))).toBe(true);
      for (const { scope, index } of [
        { scope: a1Scope, index: 'requests_by_account' },
        { scope: { accounts: ['a1', 'a2'], clients: null }, index: 'requests_by_account' },
        { scope: { accounts: null, clients: ['c1', 'c2'] }, index: 'requests_by_client' },
        { scope: { accounts: ['a1'], clients: ['c1', 'c2'] }, index: 'requests_by_account' },
        { scope: { accounts: null, clients: null, source: 'proxy' as const, efforts: ['high'] }, index: PROXY_PAGE_INDEX },
      ]) {
        const { reads } = traceActivitySql(db, secrets.databaseKey, (traced) => {
          requestPage(() => traced, { day: null, failedOnly: false, scope, before: null });
          requestPage(() => traced, { day: null, failedOnly: true, scope, before: Number.MAX_SAFE_INTEGER });
          requestDaySummaries(() => traced, () => [], scope);
        });
        const requestReads = reads.filter((sql) => /\bFROM requests\b/.test(sql));
        expect(requestReads.length).toBeGreaterThan(0);
        // Failed pages read only failures; day counts read only covering indexes unless effort needs each request's JSON.
        const [failedPage] = requestReads.filter((sql) => sql.includes('failed = 1'));
        expect(queryPlan(db, failedPage!).join('\n')).toMatch(/USING INDEX requests_failed/);
        if (!('efforts' in scope)) {
          const [days] = requestReads.filter((sql) => sql.includes('GROUP BY day'));
          for (const step of queryPlan(db, days!).filter((detail) => /requests/.test(detail))) expect(step).toContain('USING COVERING INDEX');
        }
        for (const sql of requestReads) expect(queryPlan(db, sql).join('\n')).not.toContain('TEMP B-TREE');
        expect(requestReads.some((sql) => queryPlan(db, sql).join('\n').includes(`INDEX ${index}`))).toBe(true);
      }
    } finally { db.close(); }
  });

  it('uses in-memory temp_store on keyed connections, switches to FILE during VACUUM, and restores MEMORY even on failure', async () => {
    const Database = (await import('better-sqlite3-multiple-ciphers')).default;
    const { openActivityDb, openKeyed } = await import('./activityDb');
    activityLog.append(event(daysAgo(0), { requestId: 'temp-store-check' }));
    activityLog.close();
    const db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      expect(db.pragma('temp_store', { simple: true })).toBe(2);
      expect(db.pragma('cache_size', { simple: true })).toBe(-16000);
      db.prepare("DELETE FROM meta WHERE key = 'incremental-vacuum-enabled'").run();
    } finally { db.close(); }
    const origExec = Database.prototype.exec;
    const duringVacuum: unknown[] = [];
    const execSpy = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: typeof db, sql: string) {
      if (sql === 'VACUUM') {
        duringVacuum.push(this.pragma('temp_store', { simple: true }));
        if (duringVacuum.length === 1) throw new Error('injected vacuum failure');
      }
      return origExec.call(this, sql);
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const failed = openActivityDb(dbFile, secrets.databaseKey);
      try {
        expect(failed.pragma('temp_store', { simple: true })).toBe(2);
        expect(failed.prepare("SELECT 1 FROM meta WHERE key = 'incremental-vacuum-enabled'").get()).toBeUndefined();
      } finally { failed.close(); }
      const migrated = openActivityDb(dbFile, secrets.databaseKey);
      const reader = openKeyed(dbFile, secrets.databaseKey, { readonly: true });
      try {
        expect(duringVacuum).toEqual([1, 1]);
        expect(migrated.pragma('temp_store', { simple: true })).toBe(2);
        expect(migrated.pragma('auto_vacuum', { simple: true })).toBe(2);
        expect(reader.pragma('temp_store', { simple: true })).toBe(2);
        expect(reader.pragma('cache_size', { simple: true })).toBe(-16000);
      } finally { reader.close(); migrated.close(); }
    } finally { execSpy.mockRestore(); errSpy.mockRestore(); }
  });
});
