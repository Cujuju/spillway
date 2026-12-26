import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { localDay } from '@shared/activityCounts';
import { ActivityLog } from './activityStore';
import { importClientFile } from './clientLogImport';

const PARENT = '019b0000-0000-7000-8000-000000000001';
const PARENT_TURN = '019b0000-1000-7000-8000-000000000001';
const CHILD = '019b0000-2000-7000-8000-000000000001';
const CHILD_TURN = '019b0000-3000-7000-8000-000000000001';

let dir: string;
let log: ActivityLog;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'spillway-codex-fork-'));
  log = new ActivityLog({ activityDb: path.join(dir, 'activity.db'), legacyActivityDir: path.join(dir, 'legacy'), databaseKey: 'ab'.repeat(32), retentionDays: 30 });
});
afterEach(() => { log.close(); rmSync(dir, { recursive: true, force: true }); });

const at = new Date().toISOString();
const parentMeta = { type: 'session_meta', payload: { id: PARENT, session_id: PARENT, originator: 'codex_vscode', cli_version: '0.1.0' } };
const childMeta = {
  fork: { type: 'session_meta', payload: { id: CHILD, session_id: CHILD, forked_from_id: PARENT, originator: 'codex_cli_rs', cli_version: '0.2.0' } },
  subagent: { type: 'session_meta', payload: { id: CHILD, session_id: PARENT, source: { subagent: { thread_spawn: { parent_thread_id: PARENT } } }, originator: 'codex_cli_rs', cli_version: '0.2.0' } },
};
/** One request, `input` tokens large, as Codex logs it: with or without a token_usage_record. */
const turn = (id: string, session: string, input: number, record: boolean) => {
  const usage = { input_tokens: input, cached_input_tokens: 0, output_tokens: 1 };
  return [
    { type: 'turn_context', payload: { model: 'gpt-6', turn_id: id } },
    record
      ? { type: 'token_usage_record', payload: { session_id: session, turn_id: id, response_id: `resp_${input}`, usage } }
      : { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } } },
  ];
};
const importLog = async (name: string, lines: object[]) => {
  const file = path.join(dir, name);
  writeFileSync(file, lines.map((l) => `${JSON.stringify({ timestamp: at, ...l })}\n`).join(''));
  await importClientFile(file, 'codex', log);
};

const cases = (['fork', 'subagent'] as const).flatMap((kind) => [true, false].flatMap((record) =>
  [true, false].map((parentFirst) => ({ kind, record, parentFirst }))));
it.each(cases)('credits a $kind with copied parent history to itself (record: $record, parent first: $parentFirst)', async ({ kind, record, parentFirst }) => {
  const history = [parentMeta, ...turn(PARENT_TURN, PARENT, 10, record)];
  const importParent = () => importLog('parent.jsonl', history);
  if (parentFirst) await importParent();
  await importLog('child.jsonl', [childMeta[kind], ...history, ...turn(CHILD_TURN, kind === 'fork' ? CHILD : PARENT, 20, record)]);
  if (!parentFirst) await importParent();
  const events = log.day(localDay(Date.parse(at)));
  expect(events).toHaveLength(2);
  expect(events.find((e) => e.inputTokens === 20)).toMatchObject({
    sessionId: `codex:${CHILD}`, parentSessionId: `codex:${PARENT}`, sessionKind: kind, clientVersion: '0.2.0',
  });
  expect(events.find((e) => e.inputTokens === 10)).toMatchObject({
    sessionId: `codex:${PARENT}`, parentSessionId: null, sessionKind: 'root', clientVersion: '0.1.0',
  });
});

it('keeps a fork apart from its parent when the copied turn ids are not time-ordered', async () => {
  await importLog('child.jsonl', [childMeta.fork, parentMeta, ...turn('turn-1', PARENT, 10, true), childMeta.fork, ...turn('turn-2', CHILD, 20, false)]);
  const events = log.day(localDay(Date.parse(at)));
  expect(events.find((e) => e.inputTokens === 10)).toMatchObject({ sessionId: `codex:${PARENT}`, sessionKind: 'root', clientVersion: '0.1.0' });
  expect(events.find((e) => e.inputTokens === 20)).toMatchObject({ sessionId: `codex:${CHILD}`, parentSessionId: `codex:${PARENT}`, sessionKind: 'fork', clientVersion: '0.2.0' });
});
