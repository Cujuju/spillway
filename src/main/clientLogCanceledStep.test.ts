import path from 'node:path';
import { expect, it } from 'vitest';
import { CONVERSATION_STEPS, TRANSCRIPT_LINES, writeConversationDb } from './antigravityConversation.fixture';
import { dir, log, mkdir, poll, rm, start, writeFile } from './clientLogWatcher.fixture';

it('imports a request canceled after the last transcript line on the next poll, without a watcher event', async () => {
  const cli = path.join(dir, 'gemini', 'antigravity-cli');
  const logs = path.join(cli, 'brain', 'conv', '.system_generated', 'logs');
  const db = path.join(cli, 'conversations', 'conv.db');
  await mkdir(logs, { recursive: true });
  await mkdir(path.dirname(db));
  await writeFile(path.join(logs, 'transcript.jsonl'), `${JSON.stringify(TRANSCRIPT_LINES[0])}\n`);
  writeConversationDb(db, CONVERSATION_STEPS.filter((s) => s.blob === 'userInput'));
  const stored = () => log.db.prepare("SELECT json_extract(event, '$.outputTokens') AS output, json_extract(event, '$.outcome.stopReason') AS reason FROM requests").all();
  await start();
  expect(stored()).toEqual([]);
  await rm(db);
  writeConversationDb(db, CONVERSATION_STEPS.filter((s) => s.blob === 'userInput' || s.blob === 'canceled'));
  await poll();
  expect(stored()).toEqual([{ output: 667, reason: 'CORTEX_STEP_STATUS_CANCELED' }]);
});
