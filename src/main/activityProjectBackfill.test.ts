import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { beforeEach, expect, it } from 'vitest';
import { activityLog, daysAgo, dbFile, dir, event, localDay, secrets, storedCount } from './activityLog.fixture';
import { openActivityDb } from './activityDb';
import { CONVERSATION_STEPS, TRANSCRIPT_LINES, writeConversationDb } from './antigravityConversation.fixture';
import { importClientFile, type ImportSink } from './clientLogImport';

const PROJECT = 'file:///work/api';
const at = daysAgo(0);
const proxy = () => event(at, { requestId: 'proxy', upstreamId: 'msg_1', sessionId: 'claude:s' });
const logged = (workspace?: string) => event(at, { requestId: 'client-log:claude:1', source: 'client-log', authIndex: null, upstreamId: 'msg_1', sessionId: 'claude:s', ...(workspace ? { workspace } : {}) });
const stored = () => activityLog.day(localDay(at.getTime()), false);
const sink: ImportSink = { checkpoint: (f) => activityLog.checkpoint(f), importBatch: (f, state, events) => activityLog.importBatch(f, state, events) };
/** Reopens the database as the first version with the project migration does. */
const upgrade = () => {
  activityLog.close();
  const db = openActivityDb(dbFile, secrets.databaseKey);
  db.exec("DELETE FROM meta WHERE key = 'client-log-project-backfilled-v1'");
  db.close();
};

beforeEach(() => activityLog.clear());

it.each([
  ['the log line follows the proxy record', [proxy(), logged(PROJECT)]],
  ['the proxy record follows the log line', [logged(PROJECT), proxy()]],
  ['a re-read log adds it', [proxy(), logged(), logged(PROJECT)]],
  ['a re-read log replaces a worktree folder', [proxy(), logged('file:///trees/fix-1'), logged(PROJECT)]],
])('stores a proxied request’s project when %s', (_name, events) => {
  for (const e of events) activityLog.append(e);
  expect(storedCount()).toBe(1);
  expect(stored()[0]).toMatchObject({ source: 'proxy', workspace: PROJECT });
});

it.each([
  ['fills stored requests', false],
  ['leaves cleared history cleared', true],
])('re-reading logs once after upgrading %s', async (_name, cleared) => {
  const file = path.join(dir, `upgrade-${cleared}.jsonl`);
  const line = (id: string) => JSON.stringify({ timestamp: at.toISOString(), type: 'assistant', sessionId: 's', cwd: '/work/api', message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 } } }) + '\n';
  const importLog = (strip = false) => importClientFile(file, 'claude', { ...sink,
    importBatch: (f, state, events) => sink.importBatch(f, state, strip ? events.map((e) => ({ ...e, workspace: undefined })) : events),
  });
  writeFileSync(file, line('old'));
  await importLog(true);
  if (cleared) activityLog.clear();
  upgrade();
  appendFileSync(file, line('new'));
  await importLog();
  expect(stored().map((r) => [r.upstreamId, r.workspace]).sort()).toEqual([['new', PROJECT], ...(cleared ? [] : [['old', PROJECT]])]);
  expect(await importLog()).toBe(false);
});

it('imports a compressed rollout that no longer starts with the log read before upgrading', async () => {
  const plain = path.join(dir, 'rollout.jsonl');
  const json = (r: object) => JSON.stringify(r) + '\n';
  const head = json({ type: 'session_meta', payload: { id: 's', cwd: '/work/api' } }) + json({ type: 'turn_context', payload: { model: 'gpt-6.2-sol' } });
  const usage = (id: string) => json({ type: 'token_usage_record', timestamp: at.toISOString(), payload: { response_id: id, usage: { input_tokens: 1, output_tokens: 1 } } });
  writeFileSync(plain, head + usage('r1'));
  await importClientFile(plain, 'codex', sink);
  upgrade();
  rmSync(plain);
  writeFileSync(`${plain}.zst`, zstdCompressSync(head + usage('r2')));
  await importClientFile(`${plain}.zst`, 'codex', sink);
  expect(storedCount()).toBe(2);
});

it('keeps cleared Antigravity requests cleared when their database is missing during the re-read', async () => {
  const root = path.join(dir, 'antigravity-acp');
  const file = path.join(root, 'brain', 'c', '.system_generated', 'logs', 'transcript.jsonl');
  const conversation = path.join(root, 'conversations', 'c.db');
  for (const f of [file, conversation]) mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(file, TRANSCRIPT_LINES.map((l) => JSON.stringify(l) + '\n').join(''));
  writeConversationDb(conversation, CONVERSATION_STEPS);
  await importClientFile(file, 'antigravity', sink);
  expect(activityLog.totalsList()).not.toEqual([]);
  activityLog.clear();
  upgrade();
  renameSync(conversation, `${conversation}.away`);
  await importClientFile(file, 'antigravity', sink);
  renameSync(`${conversation}.away`, conversation);
  await importClientFile(file, 'antigravity', sink);
  expect(activityLog.totalsList()).toEqual([]);
});
