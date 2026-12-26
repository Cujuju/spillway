import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { describe, expect, it, vi } from 'vitest';
import { claudeTranscriptTitle, codexIndexTitles, conversationNames, nativeConversationId, readClaudeFiles, t3ThreadSessions } from './conversationNames';

vi.mock('node:fs/promises', { spy: true });

describe('nativeConversationId', () => {
  it("takes the client's own ID, without a subagent suffix", () => {
    expect(nativeConversationId('claude:839993f5-1b6e-4df8-9026-3ff1a1c0d7a4')).toEqual({ client: 'claude', id: '839993f5-1b6e-4df8-9026-3ff1a1c0d7a4' });
    expect(nativeConversationId('codex:01a1:agent:reviewer')).toEqual({ client: 'codex', id: '01a1' });
    expect(nativeConversationId('agy:ea10694f-5ce1-4baa-a549-39472294d4a1')).toEqual({ client: 'agy', id: 'ea10694f-5ce1-4baa-a549-39472294d4a1' });
    expect(nativeConversationId('agy:ea10694f-5ce1-4baa-a549-39472294d4a1:agent:sub')).toEqual({ client: 'agy', id: 'ea10694f-5ce1-4baa-a549-39472294d4a1' });
    expect(nativeConversationId('opencode:x')).toBeNull();
  });
});

describe('Antigravity title resolution', () => {
  it('resolves T3 Code thread titles and falls back to Antigravity conversation_summaries.db', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'spillway-ag-titles-'));
    const t3Dir = path.join(dir, 't3');
    const geminiDir = path.join(dir, 'gemini');
    const cliDir = path.join(geminiDir, 'antigravity-cli');
    vi.stubEnv('T3_USERDATA_DIR', t3Dir);
    vi.stubEnv('GEMINI_HOME', geminiDir);
    vi.stubEnv('CODEX_HOME', path.join(dir, 'codex'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'claude'));
    try {
      await mkdir(t3Dir, { recursive: true });
      await mkdir(cliDir, { recursive: true });
      const t3Db = new Database(path.join(t3Dir, 'statev2.sqlite'));
      try {
        t3Db.exec(`
          CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT);
          CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, payload_json TEXT);
        `);
        t3Db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)').run('t1', 'Antigravity support');
        t3Db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?)').run('t1', JSON.stringify({ nativeThreadRef: { nativeId: 'conv-t3' } }));
      } finally { t3Db.close(); }
      const sumDb = new Database(path.join(cliDir, 'conversation_summaries.db'));
      try {
        sumDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)');
        sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('conv-t3', 'Summary fallback should lose to T3');
        sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('conv-cli', 'CLI conversation title');
      } finally { sumDb.close(); }
      const resolved = await conversationNames.names(['agy:conv-t3', 'agy:conv-cli', 'agy:missing']);
      expect(resolved).toEqual({
        'agy:conv-t3': 'Antigravity support',
        'agy:conv-cli': 'CLI conversation title',
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('names', () => {
  it('stops looking up Claude Code transcripts once its signal aborts', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'spillway-claude-titles-'));
    const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    vi.stubEnv('T3_USERDATA_DIR', path.join(dir, 't3'));
    vi.stubEnv('GEMINI_HOME', path.join(dir, 'gemini'));
    vi.stubEnv('CODEX_HOME', path.join(dir, 'codex'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'claude'));
    try {
      await mkdir(path.join(dir, 'claude', 'projects', 'p'), { recursive: true });
      await writeFile(path.join(dir, 'claude', 'projects', 'p', `${uuid}.jsonl`), '{"type":"custom-title","customTitle":"Mine"}\n');
      expect(await conversationNames.names([`claude:${uuid}`], AbortSignal.abort())).toEqual({});
      expect(await conversationNames.names([`claude:${uuid}`])).toEqual({ [`claude:${uuid}`]: 'Mine' });
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

it.skipIf(process.platform === 'win32')('follows linked projects and transcripts for titles only', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'spillway-linked-titles-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
  const projects = path.join(dir, 'projects');
  const outside = path.join(dir, 'outside');
  try {
    await mkdir(path.join(projects, 'local'), { recursive: true });
    await mkdir(outside);
    const file = path.join(outside, 'one.jsonl');
    await writeFile(file, '{"type":"custom-title","customTitle":"Mine"}');
    await symlink(outside, path.join(projects, 'linked'), 'dir');
    await symlink(file, path.join(projects, 'local', 'two.jsonl'));
    expect([...(await readClaudeFiles('titles')).keys()].sort()).toEqual(['one.jsonl', 'two.jsonl']);
    expect((await readClaudeFiles('evaluation')).size).toBe(0);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it('stats only the transcripts that exist, and finds a new one after the list refreshes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'spillway-claude-lookup-'));
  const uuid = (n: number) => `0f8fad5b-d9cb-469f-a165-${String(n).padStart(12, '0')}`;
  vi.stubEnv('T3_USERDATA_DIR', path.join(dir, 't3'));
  vi.stubEnv('GEMINI_HOME', path.join(dir, 'gemini'));
  vi.stubEnv('CODEX_HOME', path.join(dir, 'codex'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'claude'));
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  const transcript = async (project: string, id: string, title: string) => {
    await mkdir(path.join(dir, 'claude', 'projects', project), { recursive: true });
    await writeFile(path.join(dir, 'claude', 'projects', project, `${id}.jsonl`), `{"type":"custom-title","customTitle":"${title}"}\n`);
  };
  try {
    for (let n = 0; n < 5; n++) await transcript(`p${n}`, uuid(n), `Title ${n}`);
    const ids = [`claude:${uuid(4)}`, `claude:${uuid(4)}:agent:a1`, ...Array.from({ length: 20 }, (_, n) => `claude:${uuid(100 + n)}`)];
    vi.mocked(stat).mockClear();
    expect(await conversationNames.names(ids)).toEqual({ [ids[0]!]: 'Title 4', [ids[1]!]: 'Title 4' });
    expect(stat).toHaveBeenCalledTimes(2);
    await transcript('p1', uuid(100), 'Started later');
    vi.setSystemTime(Date.now() + 30_000);
    expect(await conversationNames.names([ids[2]])).toEqual({ [ids[2]!]: 'Started later' });
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('t3ThreadSessions', () => {
  it('maps each T3 Code thread to its provider sessions, as the proxy names them', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'spillway-t3-sessions-'));
    vi.stubEnv('T3_USERDATA_DIR', dir);
    try {
      const db = new Database(path.join(dir, 'statev2.sqlite'));
      try {
        db.exec('CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, driver TEXT, payload_json TEXT)');
        const insert = db.prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?)');
        const ref = (nativeId: string | null) => JSON.stringify({ nativeThreadRef: nativeId === null ? null : { nativeId } });
        insert.run('switched', 'codex', ref('01a2258b'));
        insert.run('switched', 'claudeAgent', ref('ae1d3e81'));
        insert.run('agy', 'antigravity', ref('84112528'));
        insert.run('pending', 'codex', ref(null));
        insert.run('other-driver', 'kiro', ref('k1'));
      } finally { db.close(); }
      expect(Object.fromEntries(t3ThreadSessions(['switched', 'agy', 'pending', 'other-driver', 'absent']))).toEqual({
        switched: ['codex:01a2258b', 'claude:ae1d3e81'], agy: ['agy:84112528'], pending: [], 'other-driver': [], absent: [],
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('claudeTranscriptTitle', () => {
  it('prefers the last title the user set over generated ones', () => {
    const lines = [
      '{"type":"ai-title","aiTitle":"First guess"}',
      '{"type":"custom-title","customTitle":"Mine"}',
      '{"type":"ai-title","aiTitle":"Later guess"}',
      '{"type":"custom-title","customTitle":"Mine, renamed"}',
      '{"type":"user","message":"x"}',
    ];
    expect(claudeTranscriptTitle(lines.join('\n'))).toBe('Mine, renamed');
    expect(claudeTranscriptTitle([lines[0], lines[2], '{"type":"ai-title",'].join('\n'))).toBe('Later guess');
    expect(claudeTranscriptTitle('{"type":"user"}')).toBeNull();
  });
});

describe('codexIndexTitles', () => {
  it('keeps the latest name per thread', () => {
    const titles = codexIndexTitles('{"id":"t1","thread_name":"Old"}\n{"id":"t2","thread_name":"Other"}\n{"id":"t1","thread_name":"New"}\n');
    expect(titles.get('t1')).toBe('New');
    expect(titles.get('t2')).toBe('Other');
  });
});
