import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityEvent } from '@shared/types';

let root: string;
const at = (...parts: string[]) => path.join(root, ...parts);
const uri = (folder: string) => pathToFileURL(folder).href;
/** A fresh module, so each test starts with no resolved folders. */
const load = async () => (await import('./projectFolder')).projectWorkspace;

beforeEach(async () => {
  vi.resetModules();
  root = await mkdtemp(path.join(tmpdir(), 'spillway-project-'));
  vi.stubEnv('T3_USERDATA_DIR', at('t3'));
  await mkdir(at('t3'));
  await mkdir(at('api', '.git'), { recursive: true });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('names the repository for a subfolder, a linked worktree and a deleted folder inside it', async () => {
  await mkdir(at('api', 'src'));
  await mkdir(at('trees', 'fix-1'), { recursive: true });
  await writeFile(at('trees', 'fix-1', '.git'), `gitdir: ${at('api', '.git', 'worktrees', 'fix-1')}\n`);
  await mkdir(at('trees', 'relative'));
  await writeFile(at('trees', 'relative', '.git'), 'gitdir: ../../api/.git/worktrees/relative\n');
  const project = await load();
  for (const folder of [at('api'), at('api', 'src'), at('trees', 'fix-1'), at('trees', 'relative'), at('api', '.claude', 'worktrees', 'gone', 'src')]) {
    expect(project(folder)).toBe(uri(at('api')));
  }
  expect(project(uri(at('api', 'src')))).toBe(uri(at('api')));
});

it('keeps a submodule, a folder outside any repository, and a remote URI as themselves', async () => {
  await mkdir(at('api', 'lib'));
  await writeFile(at('api', 'lib', '.git'), 'gitdir: ../.git/modules/lib\n');
  const project = await load();
  expect(project(at('api', 'lib'))).toBe(uri(at('api', 'lib')));
  expect(project(at('notes'))).toBe(uri(at('notes')));
  expect(project('vscode-remote://ssh/work')).toBe('vscode-remote://ssh/work');
});

it("names a deleted T3 Code worktree's project from T3 Code's records", async () => {
  const db = new Database(at('t3', 'statev2.sqlite'));
  try {
    db.exec(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, payload_json TEXT);
      CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT);`);
    db.prepare('INSERT INTO projection_projects VALUES (?, ?)').run('p', at('api'));
    const thread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?)');
    thread.run('t', 'p', JSON.stringify({ worktreePath: at('gone', 't3-1') }));
    thread.run('local', 'p', '{}');
    thread.run('nested', 'p', JSON.stringify({ worktreePath: at('trees', 't3-3') }));
  } finally { db.close(); }
  await mkdir(at('trees', 't3-3', 'toolkit', '.git'), { recursive: true });
  const project = await load();
  expect(project(at('gone', 't3-1', 'src'))).toBe(uri(at('api')));
  expect(project(at('gone', 't3-2'))).toBe(uri(at('gone', 't3-2')));
  expect(project(at('trees', 't3-3', 'src'))).toBe(uri(at('api')));
  expect(project(at('trees', 't3-3', 'toolkit', 'src'))).toBe(uri(at('trees', 't3-3', 'toolkit')));
});

const claude = (id: string, cwd: string) => ({ timestamp: '2026-12-01T00:00:00Z', type: 'assistant', sessionId: 's', cwd, message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 1 } } });
const codex = (cwd: string) => [
  { type: 'session_meta', timestamp: '2026-12-01T00:00:00Z', payload: { id: 's', cwd } },
  { type: 'turn_context', timestamp: '2026-12-01T00:00:00Z', payload: { model: 'gpt-5.5', turn_id: 't', cwd: path.join(cwd, 'src') } },
  { type: 'token_usage_record', timestamp: '2026-12-01T00:00:01Z', payload: { response_id: 'r', usage: { input_tokens: 1, output_tokens: 1 } } },
];
it.each(['claude', 'codex'] as const)("stores the starting folder's project on %s requests", async (provider) => {
  await mkdir(at('other', '.git'), { recursive: true });
  const lines = provider === 'claude' ? [claude('m1', at('api', 'src')), claude('m2', at('other'))] : codex(at('api'));
  const file = at('log.jsonl');
  await writeFile(file, lines.map((l) => JSON.stringify(l) + '\n').join(''));
  const events: ActivityEvent[] = [];
  const { importClientFile } = await import('./clientLogImport');
  await importClientFile(file, provider, { checkpoint: () => undefined, importBatch: (_f, _s, batch) => { events.push(...batch); } });
  expect(events.length).toBeGreaterThan(0);
  expect(new Set(events.map((e) => e.workspace))).toEqual(new Set([uri(at('api'))]));
});
