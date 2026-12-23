import { beforeEach, expect, it } from 'vitest';
import { activityLog, daysAgo, dbFile, event, localDay, secrets, storedCount } from './activityLog.fixture';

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

it('re-reads every client log once after upgrading', async () => {
  activityLog.close();
  const { openActivityDb } = await import('./activityDb');
  const checkpoints = (change?: string) => {
    const db = openActivityDb(dbFile, secrets.databaseKey);
    try {
      const n = db.prepare('SELECT count(*) FROM client_log_checkpoints').pluck().get();
      if (change) db.exec(change);
      return n;
    } finally { db.close(); }
  };
  const saved = "INSERT OR REPLACE INTO client_log_checkpoints VALUES ('/claude/projects/p/s.jsonl', '{}')";
  checkpoints(`DELETE FROM meta WHERE key = 'client-log-project-backfilled-v1'; ${saved}`);
  expect(checkpoints(saved)).toBe(0);
  expect(checkpoints('DELETE FROM client_log_checkpoints')).toBe(1);
});
