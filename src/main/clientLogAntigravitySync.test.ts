import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { type ImportSink } from './clientLogSync';
import type { ActivityEvent } from '@shared/types';
import { watch, mkdtemp, mkdir, writeFile, appendFile, rm, readdir, utimes, clientLogFiles, clientLogRoots, importClientFile, startClientLogSync } from './clientLogSync.fixture';

it('walks canonical Antigravity logs without reading skipped subtrees', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'spillway-walk-'));
  const session = path.join(dir, 'brain', 'session');
  const skipped = path.join(session, '.system_generated', 'steps');
  const logs = path.join(session, 'logs');
  const expected = ['transcript.jsonl', 'transcript.jsonl.zst'].map((name) => path.join(logs, name));
  try {
    await mkdir(skipped, { recursive: true });
    await mkdir(logs, { recursive: true });
    await writeFile(path.join(skipped, 'transcript.jsonl'), '');
    for (const file of expected) await writeFile(file, '');
    vi.mocked(readdir).mockClear();
    const files: string[] = [];
    for await (const file of clientLogFiles(dir, 'antigravity')) files.push(file);
    expect(files.sort()).toEqual(expected);
    expect(vi.mocked(readdir).mock.calls.map(([dir]) => dir)).not.toContain(skipped);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('resolves the Antigravity ACP root from T3 userdata, T3 home, or the default home', () => {
  const home = path.join(tmpdir(), 't3-home');
  const userdata = path.join(tmpdir(), 't3-userdata');
  const acpRoot = () => clientLogRoots().filter(({ provider }) => provider === 'antigravity').map(({ dir }) => dir);
  const providerPath = ['providers', 'antigravity'];
  vi.stubEnv('T3CODE_HOME', home);
  vi.stubEnv('T3_USERDATA_DIR', userdata);
  try {
    expect(acpRoot()).toContain(path.join(userdata, ...providerPath));
    expect(acpRoot()).not.toContain(path.join(home, 'userdata', ...providerPath));
    vi.stubEnv('T3_USERDATA_DIR', undefined);
    expect(acpRoot()).toContain(path.join(home, 'userdata', ...providerPath));
    vi.stubEnv('T3CODE_HOME', undefined);
    expect(acpRoot()).toContain(path.join(homedir(), '.t3', 'userdata', ...providerPath));
  } finally { vi.unstubAllEnvs(); }
});

it('discovers Antigravity transcripts across ACP and CLI roots, checkpoints appends, and ignores full/chunk duplicates', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'spillway-ag-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'claude'));
  vi.stubEnv('CODEX_HOME', path.join(dir, 'codex'));
  vi.stubEnv('T3_USERDATA_DIR', path.join(dir, 't3'));
  vi.stubEnv('GEMINI_HOME', path.join(dir, 'gemini'));
  const acpLogs = path.join(dir, 't3', 'providers', 'antigravity', 'acct', 'antigravity-acp', 'brain', 'conv-acp', '.system_generated', 'logs');
  const cliLogs = path.join(dir, 'gemini', 'antigravity-cli', 'brain', 'conv-cli', '.system_generated', 'logs');
  const step = (idx: number, at: string) => JSON.stringify({
    step_index: idx, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at,
    model: 'gemini-4-neon-medium', input_tokens: 100, cache_read_tokens: 400, output_tokens: 25,
  }) + '\n';
  const states = new Map<string, string>();
  const records = new Map<string, ActivityEvent>();
  const sink: ImportSink = {
    checkpoint: (f) => states.get(f),
    importBatch: (f, s, events) => { states.set(f, s); for (const e of events) records.set(e.requestId, e); },
  };
  try {
    await mkdir(path.join(acpLogs, 'chunks', 'transcript'), { recursive: true });
    await mkdir(cliLogs, { recursive: true });
    const acpFile = path.join(acpLogs, 'transcript.jsonl');
    const cliFile = path.join(cliLogs, 'transcript.jsonl');
    await writeFile(acpFile, step(1, '2026-11-22T10:00:00Z'));
    // Duplicate sibling files must be ignored by the scanner.
    await writeFile(path.join(acpLogs, 'transcript_full.jsonl'), step(1, '2026-11-22T10:00:00Z'));
    await writeFile(path.join(acpLogs, 'chunks', 'transcript', '00000000.jsonl'), step(1, '2026-11-22T10:00:00Z'));
    await writeFile(cliFile, step(2, '2026-11-22T10:01:00Z'));
    await writeFile(path.join(dir, 't3', 'providers', 'antigravity', 'acct', 'antigravity-acp', 'antigravity-oauth-token'),
      JSON.stringify({ id_token_email: 'User@Example.com' }));
    sink.resolveAccount = (provider, email) => (provider === 'antigravity' && email.toLowerCase() === 'user@example.com' ? 'cred-ag-1' : null);
    let done!: () => void;
    const idle = new Promise<void>((resolve) => { done = resolve; });
    const progress = vi.fn((p) => { if (p.state === 'idle') done(); });
    const stop = startClientLogSync(sink, vi.fn(), progress);
    await idle; await stop();
    expect(progress.mock.calls.at(-1)?.[0]).toMatchObject({ state: 'idle', filesDone: 2, filesTotal: 2 });
    expect([...records.values()]).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'antigravity', client: 'antigravity-acp', sessionId: 'agy:conv-acp', model: 'gemini-4-neon', reasoningEffort: 'medium', authIndex: 'cred-ag-1', inputTokens: 500, cachedTokens: 400, outputTokens: 25 }),
      expect.objectContaining({ provider: 'antigravity', client: 'antigravity-cli', sessionId: 'agy:conv-cli', model: 'gemini-4-neon', reasoningEffort: 'medium', authIndex: null, inputTokens: 500, cachedTokens: 400, outputTokens: 25 }),
    ]));
    // Resumes from checkpoint on append without re-reading earlier lines.
    await appendFile(acpFile, step(3, '2026-11-22T10:02:00Z'));
    expect(await importClientFile(acpFile, 'antigravity', sink)).toBe(true);
    expect(records.size).toBe(3);
    expect(await importClientFile(acpFile, 'antigravity', sink)).toBe(false);
  } finally { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); }
});

it('resolves Antigravity authIndex at batch commit when the account map arrives or changes mid-scan', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'spillway-ag-late-map-'));
  const agRoot = path.join(dir, 'antigravity-acp');
  const logDir = path.join(agRoot, 'brain', 'conv-late', '.system_generated', 'logs');
  const file = path.join(logDir, 'transcript.jsonl');
  let state: string | undefined;
  let calls = 0;
  const committed: ActivityEvent[] = [];
  const sink: ImportSink = {
    checkpoint: () => state,
    // First call during file open returns an old mapping; commit-time lookup returns the replacement mapping.
    resolveAccount: (_provider, email) => (email === 'late@example.com' ? (++calls >= 2 ? 'cred-new' : 'cred-old') : null),
    importBatch: (_, s, events) => { state = s; committed.push(...events); },
  };
  try {
    await mkdir(logDir, { recursive: true });
    await writeFile(path.join(agRoot, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: 'late@example.com' }));
    await writeFile(file, JSON.stringify({
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-11-22T10:00:00Z', model: 'gemini-4-neon-high',
      input_tokens: 100, cache_read_tokens: 0, output_tokens: 10,
    }) + '\n');
    expect(await importClientFile(file, 'antigravity', sink)).toBe(true);
    expect(committed).toHaveLength(1);
    expect(committed[0]?.authIndex).toBe('cred-new');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('reads Antigravity parent_conversation_id from conversation_summaries.db and relinks late updates', async () => {
  const Database = (await import('better-sqlite3-multiple-ciphers')).default;
  const { ActivityLog } = await import('./activityStore');
  const dir = await mkdtemp(path.join(tmpdir(), 'spillway-ag-parents-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'claude'));
  vi.stubEnv('CODEX_HOME', path.join(dir, 'codex'));
  vi.stubEnv('T3_USERDATA_DIR', path.join(dir, 't3'));
  vi.stubEnv('GEMINI_HOME', path.join(dir, 'gemini'));
  const agRoot = path.join(dir, 't3', 'providers', 'antigravity', 'acct', 'antigravity-acp');
  const summaryDbPath = path.join(agRoot, 'conversation_summaries.db');
  const childLogs = path.join(agRoot, 'brain', 'conv-child', '.system_generated', 'logs');
  const lateLogs = path.join(agRoot, 'brain', 'conv-late', '.system_generated', 'logs');
  const log = new ActivityLog({ activityDb: path.join(dir, 'activity.db'), legacyActivityDir: path.join(dir, 'legacy'), databaseKey: 'ab'.repeat(32), retentionDays: 30 });
  const nowIso = new Date().toISOString();
  const transcript = [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso }),
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 0, output_tokens: 20, thinking: 'plan' }),
  ].join('\n') + '\n';
  try {
    await mkdir(childLogs, { recursive: true });
    await mkdir(lateLogs, { recursive: true });
    const summaryDb = new Database(summaryDbPath);
    summaryDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT NOT NULL DEFAULT "")');
    summaryDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('conv-child', 'conv-root');
    summaryDb.close();
    await writeFile(path.join(childLogs, 'transcript.jsonl'), transcript);
    await writeFile(path.join(lateLogs, 'transcript.jsonl'), transcript);

    const runOnce = async () => {
      let done!: () => void;
      const idle = new Promise<void>((resolve) => { done = resolve; });
      const stop = startClientLogSync(log, vi.fn(), (p) => { if (p.state === 'idle') done(); });
      await idle; await stop();
    };
    await runOnce();
    const initial = log.page({ day: null, failedOnly: false, scope: { accounts: null, clients: null, source: 'all' }, before: null }).events;
    expect(initial.find((e) => e.sessionId === 'agy:conv-child')).toMatchObject({ parentSessionId: 'agy:conv-root', sessionKind: 'subagent', turnKey: 'agy:0', hasThinking: true });
    expect(initial.find((e) => e.sessionId === 'agy:conv-late')).toMatchObject({ parentSessionId: null, sessionKind: 'root', turnKey: 'agy:0', hasThinking: true });

    // Late write to conversation_summaries.db relinks conv-late on next scan without duplicating rows.
    const lateDb = new Database(summaryDbPath);
    lateDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('conv-late', 'conv-root');
    lateDb.close();
    await utimes(summaryDbPath, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
    await runOnce();
    const updated = log.page({ day: null, failedOnly: false, scope: { accounts: null, clients: null, source: 'all' }, before: null }).events;
    expect(updated).toHaveLength(2);
    expect(updated.find((e) => e.sessionId === 'agy:conv-late')).toMatchObject({ parentSessionId: 'agy:conv-root', sessionKind: 'subagent' });
  } finally { log.close(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); }
});

it('re-imports a log awaiting its database on the next poll, which no watcher event announces (#533)', async () => {
  const { CONVERSATION_STEPS, TRANSCRIPT_LINES, writeConversationDb } = await import('./antigravityConversation.fixture');
  const { CLIENT_LOG_POLL_MS } = await import('./clientLogSync');
  const dir = await mkdtemp(path.join(tmpdir(), 'spillway-ag-awaiting-'));
  for (const [name, sub] of [['CLAUDE_CONFIG_DIR', 'claude'], ['CODEX_HOME', 'codex'], ['T3_USERDATA_DIR', 't3'], ['GEMINI_HOME', 'gemini']] as const) vi.stubEnv(name, path.join(dir, sub));
  const cli = path.join(dir, 'gemini', 'antigravity-cli');
  const logs = path.join(cli, 'brain', 'conv', '.system_generated', 'logs');
  const db = path.join(cli, 'conversations', 'conv.db');
  const records = new Map<string, ActivityEvent>();
  const states = new Map<string, string>();
  const sink: ImportSink = { checkpoint: (f) => states.get(f), importBatch: (f, s, events) => { states.set(f, s); for (const e of events) records.set(e.requestId, e); } };
  const thinking = () => [...records.values()].filter((e) => e.sessionKind !== 'compaction').map((e) => e.thinkingTokens).sort();
  let idle!: Promise<void>, done!: () => void;
  const nextIdle = () => { idle = new Promise<void>((resolve) => { done = resolve; }); };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let stop: (() => Promise<void>) | undefined;
  try {
    await mkdir(logs, { recursive: true });
    await mkdir(path.dirname(db));
    await writeFile(path.join(logs, 'transcript.jsonl'), TRANSCRIPT_LINES.map((l) => JSON.stringify(l) + '\n').join(''));
    // agy appended step 7's line before writing the step's usage.
    writeConversationDb(db, [...CONVERSATION_STEPS.filter((s) => s.idx < 7), { idx: 7, blob: 'planner2', status: 8, metadata: null }]);
    nextIdle();
    stop = startClientLogSync(sink, vi.fn(), (p) => { if (p.state === 'idle') done(); });
    await idle;
    expect(watch).toHaveBeenCalled(); // The fixture's stub, not a real watcher.
    expect(thinking()).toEqual([215, 667, null]);
    await rm(db);
    writeConversationDb(db, CONVERSATION_STEPS);
    nextIdle();
    await vi.advanceTimersByTimeAsync(CLIENT_LOG_POLL_MS);
    await idle;
    expect(thinking()).toEqual([215, 323, 667]);
  } finally { vi.useRealTimers(); await stop?.(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); }
});
