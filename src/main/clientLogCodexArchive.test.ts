import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { beforeEach, expect, it } from 'vitest';
import { codexMovedPath } from './clientLogPaths';
import { appendFile, dir, log, mkdir, rename, rm, start, stop, utimes, writeFile } from './clientLogWatcher.fixture';

const NAME = 'rollout-2026-10-30T11-00-00-019b0000-0000-7000-8000-000000000001.jsonl';
const at = '2026-10-30T11:00:00Z';
const line = (r: object) => `${JSON.stringify({ timestamp: at, ...r })}\n`;
const head = line({ type: 'session_meta', payload: { id: 's' } }) + line({ type: 'turn_context', payload: { model: 'gpt-6', turn_id: 't' } });
const usage = (id: string) => line({ type: 'token_usage_record', payload: { response_id: id, usage: { input_tokens: 1, output_tokens: 1 } } });
const active = () => path.join(dir, 'codex', 'sessions', '2026', '10', '30', NAME);
const archived = () => path.join(dir, 'codex', 'archived_sessions', NAME);
/** A fresh start walks every folder, as reopening the app does. */
const sync = async () => { await stop?.(); await start(); };
const stored = () => log.db.prepare("SELECT json_extract(event, '$.upstreamId') FROM requests ORDER BY id").pluck().all();

beforeEach(async () => {
  await mkdir(path.dirname(active()), { recursive: true });
  await mkdir(path.dirname(archived()), { recursive: true });
});

it('imports a rollout archived before it was read', async () => {
  await writeFile(archived(), head + usage('r1'));
  await sync();
  expect(stored()).toEqual(['r1']);
});

it.each(['', '.zst'])('reads each line once while a rollout moves between the folders (%s)', async (suffix) => {
  const write = (text: string) => writeFile(active() + suffix, suffix ? zstdCompressSync(text) : text);
  await write(head + usage('r1'));
  await sync();
  expect(stored()).toEqual(['r1']);
  log.clear();
  await rename(active() + suffix, archived() + suffix);
  await sync();
  expect(stored()).toEqual([]);
  await rename(archived() + suffix, active() + suffix);
  await utimes(active() + suffix, new Date(), new Date(Date.now() + 100 * 86_400_000));
  await sync();
  expect(stored()).toEqual([]);
});

it('continues in either folder from the latest read', async () => {
  await writeFile(archived(), head + usage('r1'));
  await sync();
  await rename(archived(), active());
  await appendFile(active(), usage('r2'));
  await sync();
  expect(stored()).toEqual(['r1', 'r2']);
  log.clear();
  await rename(active(), archived());
  await appendFile(archived(), usage('r3'));
  await sync();
  expect(stored()).toEqual(['r3']);
});

it('resumes a rollout compressed after it was archived', async () => {
  await writeFile(active(), head + usage('r1'));
  await sync();
  log.clear();
  await rm(active());
  await writeFile(`${archived()}.zst`, zstdCompressSync(head + usage('r1') + usage('r2')));
  await sync();
  expect(stored()).toEqual(['r2']);
});

it('pairs only the folders Codex moves rollouts between', () => {
  expect(codexMovedPath(active())).toBe(archived());
  expect(codexMovedPath(archived())).toBe(active());
  expect(codexMovedPath(path.join(dir, 'codex', 'sessions', '2026', '10', '29', NAME))).toBeNull();
  expect(codexMovedPath(path.join(dir, 'codex', 'archived_sessions', 'notes.jsonl'))).toBeNull();
});
