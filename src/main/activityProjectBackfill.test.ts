import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { activityLog, daysAgo, dbFile, dir, event, localDay, secrets, storedCount } from './activityLog.fixture';
import { openActivityDb } from './activityDb';
import { importClientFile } from './clientLogImport';

const PROJECT = 'file:///work/api';
const at = daysAgo(0);
const proxy = () => event(at, { requestId: 'proxy', upstreamId: 'msg_1', sessionId: 'claude:s' });
const logged = (workspace?: string) => event(at, { requestId: 'client-log:claude:1', source: 'client-log', authIndex: null, upstreamId: 'msg_1', sessionId: 'claude:s', ...(workspace ? { workspace } : {}) });
const stored = () => activityLog.day(localDay(at.getTime()), false);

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
  const importLog = (strip = false) => importClientFile(file, 'claude', {
    checkpoint: (f) => activityLog.checkpoint(f),
    importBatch: (f, state, events) => activityLog.importBatch(f, state, strip ? events.map((e) => ({ ...e, workspace: undefined })) : events),
  });
  writeFileSync(file, line('old'));
  await importLog(true);
  if (cleared) activityLog.clear();
  activityLog.close();
  const db = openActivityDb(dbFile, secrets.databaseKey);
  db.exec("DELETE FROM meta WHERE key = 'client-log-project-backfilled-v1'");
  db.close();

  appendFileSync(file, line('new'));
  await importLog();
  expect(stored().map((r) => [r.upstreamId, r.workspace]).sort()).toEqual([['new', PROJECT], ...(cleared ? [] : [['old', PROJECT]])]);
  expect(await importLog()).toBe(false);
});
