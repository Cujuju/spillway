import { mkdir, mkdtemp, rm, writeFile, appendFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ActivityEvent } from '@shared/types';
import { CONVERSATION_STEPS, TRANSCRIPT_LINES, writeConversationDb, type FixtureStep } from './antigravityConversation.fixture';
import { awaitingConversation, clientFileWork, importClientFile, type Checkpoint, type ImportSink } from './clientLogImport';
import { clientLogKey } from './clientLogPaths';

const CONVERSATION = 'conv-1';
/** Status agy gives a planner step while it streams; its usage arrives with DONE. */
const STREAMING_STATUS = 8;
let root: string, logs: string, transcript: string, database: string;
let states: Map<string, string>, records: Map<string, ActivityEvent>, batches: ActivityEvent[][];
const sink: ImportSink = {
  checkpoint: (f) => states.get(f),
  importBatch: (f, s, events) => { states.set(f, s); batches.push(events); for (const e of events) records.set(e.requestId, e); },
};

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'spillway-agy-recheck-'));
  logs = path.join(root, 'antigravity-acp', 'brain', CONVERSATION, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  await mkdir(path.join(root, 'antigravity-acp', 'conversations'));
  transcript = path.join(logs, 'transcript.jsonl');
  database = path.join(root, 'antigravity-acp', 'conversations', `${CONVERSATION}.db`);
  states = new Map(); records = new Map(); batches = [];
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const jsonl = (lines: object[]) => lines.map((l) => JSON.stringify(l) + '\n').join('');
const replaceDb = async (steps: FixtureStep[] | 'corrupt') => {
  await rm(database, { force: true });
  if (steps === 'corrupt') await writeFile(database, 'not a database');
  else writeConversationDb(database, steps);
};
const byStep = (step: number) => [...records.values()].find((e) => e.at === TRANSCRIPT_LINES.find((l) => l.step_index === step)!.created_at)!;
const checkpointOf = (file = transcript): Checkpoint => JSON.parse(states.get(clientLogKey(file))!);
const transcriptIds = () => new Set([2, 7, 8].map((s) => byStep(s).requestId));
const enriched = (step: number) => ({ thinking: byStep(step).thinkingTokens, latency: byStep(step).latencyMs });

it('fills transcript lines read while the database was unreadable once it can be read (#533 repro)', async () => {
  await writeFile(transcript, jsonl(TRANSCRIPT_LINES));
  await replaceDb('corrupt');
  await importClientFile(transcript, 'antigravity', sink);
  // An unreadable database never blocks usage.
  expect(records.size).toBe(3);
  expect([2, 7, 8].map(enriched)).toEqual([2, 7, 8].map(() => ({ thinking: null, latency: null })));
  // A database that changes but stays unreadable reads nothing again.
  await writeFile(database, 'still not a database');
  await importClientFile(transcript, 'antigravity', sink);
  expect(batches.at(-1)).toEqual([]);

  await replaceDb(CONVERSATION_STEPS);
  expect(await clientFileWork(transcript, sink)).toBe('import');
  await importClientFile(transcript, 'antigravity', sink);
  expect(byStep(2)).toMatchObject({ thinkingTokens: 215, latencyMs: expect.closeTo(7093.041, 2), turnKey: 'agy:1' });
  expect(byStep(7)).toMatchObject({ thinkingTokens: 323, model: 'gemini-4-neon', reasoningEffort: 'high' });
  expect(byStep(8)).toMatchObject({ thinkingTokens: 42, sessionId: `agy:${CONVERSATION}:agent:checkpoint` });
  // Same identities, plus the canceled step only the database holds.
  expect(records.size).toBe(4);
  expect(checkpointOf().recheck).toBeUndefined();
  expect(await clientFileWork(transcript, sink)).toBe('skip');
});

it('re-reads from the first line agy wrote before its step reached the database', async () => {
  const live = CONVERSATION_STEPS.filter((s) => s.idx < 7);
  await writeFile(transcript, jsonl(TRANSCRIPT_LINES));
  await replaceDb([...live, { idx: 7, blob: 'planner2', status: STREAMING_STATUS, metadata: null }]);
  await importClientFile(transcript, 'antigravity', sink);
  expect(enriched(2).thinking).toBe(215);
  expect([7, 8].map(enriched)).toEqual([{ thinking: null, latency: null }, { thinking: null, latency: null }]);
  const firstAwaiting = Buffer.byteLength(jsonl(TRANSCRIPT_LINES.slice(0, 2)));
  expect(checkpointOf().recheck).toMatchObject({ offset: firstAwaiting, context: { turn: '1', model: 'gemini-4-neon' } });
  expect(await awaitingConversation(transcript, sink)).toBe(true);

  // Appends read against the same database keep the earlier window.
  await appendFile(transcript, jsonl([{ step_index: 9, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-25T20:02:00Z' }]));
  await importClientFile(transcript, 'antigravity', sink);
  expect(checkpointOf().recheck!.offset).toBe(firstAwaiting);

  await replaceDb(CONVERSATION_STEPS);
  batches = [];
  await importClientFile(transcript, 'antigravity', sink);
  const reread = batches.flat().map((e) => e.requestId);
  expect(reread).not.toContain(byStep(2).requestId);
  expect(reread).toEqual(expect.arrayContaining([byStep(7).requestId, byStep(8).requestId]));
  expect(byStep(7)).toMatchObject({ thinkingTokens: 323, model: 'gemini-4-neon', turnKey: 'agy:1' });
  expect(byStep(8)).toMatchObject({ thinkingTokens: 42, turnKey: 'agy:1' });
  expect(records.size).toBe(4);
  expect(checkpointOf().recheck).toBeUndefined();
  // Step 9's input has no response yet.
  expect(await awaitingConversation(transcript, sink)).toBe(true);
});

it('polls the database after input or a tool result until a response follows or half an hour passes', async () => {
  const tool = { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-11-25T19:28:00Z' };
  await replaceDb(CONVERSATION_STEPS);
  for (const [lines, awaiting] of [[TRANSCRIPT_LINES.slice(0, 1), true], [TRANSCRIPT_LINES.slice(1, 2), false], [[tool], true]] as const) {
    await appendFile(transcript, jsonl([...lines]));
    await importClientFile(transcript, 'antigravity', sink);
    expect(await awaitingConversation(transcript, sink)).toBe(awaiting);
  }
  const old = new Date(Date.now() - 31 * 60_000);
  await writeFile(transcript, jsonl(TRANSCRIPT_LINES.slice(0, 1)));
  await utimes(transcript, old, old);
  await importClientFile(transcript, 'antigravity', sink);
  expect(await awaitingConversation(transcript, sink)).toBe(false);
});

it('holds no window for a step the database finished with other counts', async () => {
  await writeFile(transcript, jsonl(TRANSCRIPT_LINES.map((l) => (l.step_index === 2 ? { ...l, output_tokens: 593 } : l))));
  await replaceDb(CONVERSATION_STEPS);
  await importClientFile(transcript, 'antigravity', sink);
  expect(checkpointOf().recheck).toBeUndefined();
  await replaceDb(CONVERSATION_STEPS.map((s) => (s.idx === 2 ? { ...s, status: 5 } : s)));
  await importClientFile(transcript, 'antigravity', sink);
  // Only the database-only canceled step is offered again; no transcript line is re-read.
  expect(batches.at(-1)!.some((e) => transcriptIds().has(e.requestId))).toBe(false);
});

it('re-reads an archived transcript at decompressed offsets', async () => {
  const archive = `${transcript}.zst`;
  await writeFile(archive, zstdCompressSync(jsonl(TRANSCRIPT_LINES)));
  await replaceDb('corrupt');
  await importClientFile(archive, 'antigravity', sink);
  expect(checkpointOf(archive).recheck!.offset).toBe(Buffer.byteLength(jsonl(TRANSCRIPT_LINES.slice(0, 1))));
  await replaceDb(CONVERSATION_STEPS);
  await importClientFile(archive, 'antigravity', sink);
  expect([2, 7, 8].map((s) => byStep(s).thinkingTokens)).toEqual([215, 323, 42]);
  expect(records.size).toBe(4);
});

it('polls only logs whose database exists', async () => {
  await writeFile(transcript, jsonl(TRANSCRIPT_LINES));
  await importClientFile(transcript, 'antigravity', sink);
  // Without a database every model line awaits it, but nothing changes until one appears.
  expect(checkpointOf().recheck).toMatchObject({ conversation: null });
  expect(await awaitingConversation(transcript, sink)).toBe(false);
  await replaceDb(CONVERSATION_STEPS);
  expect(await awaitingConversation(transcript, sink)).toBe(true);
  await importClientFile(transcript, 'antigravity', sink);
  expect(byStep(2).thinkingTokens).toBe(215);
  expect(await awaitingConversation(transcript, sink)).toBe(false);
  await rm(transcript);
  expect(await awaitingConversation(transcript, sink)).toBe(false);
});
