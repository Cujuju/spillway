import { createHash } from 'node:crypto';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { archiveCursor, CAPTURE_BODY_LIMIT, DEFAULT_ARCHIVE_POLICY, type CaptureRecord } from '@shared/archive';
import { openActivityDb, type Db } from './activityDb';
import { ArchiveStore } from './archiveStore';
import { migratePieces, pieceBytes, pieceClosure, rebuild, type PieceDetail } from './archivePieces';
import { parseActivityEvent } from './sse';

const dirs: string[] = [], dbs: Db[] = [];
afterEach(() => { for (const db of dbs.splice(0)) if (db.open) db.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-archive-')); dirs.push(dir);
  const file = path.join(dir, 'activity.db');
  const db = openActivityDb(file, 'ab'.repeat(32)); dbs.push(db);
  return { db, store: new ArchiveStore(db), file };
}
function record(sequence = 1, extra: Partial<CaptureRecord> = {}): CaptureRecord {
  return { id: `capture-${sequence}`, traceId: `inbound-full-${sequence}`, epoch: 'epoch-a', sequence, startedAt: new Date().toISOString(), method: 'POST', path: '/v1/responses', status: 200, state: 'complete', reason: '', request: '{"input":"needle private prompt"}', response: 'data: {"output":"response text"}', requestType: 'application/json', responseType: 'text/event-stream', requestEncoding: '', responseEncoding: '', ...extra };
}
function observe(store: ArchiveStore, trace = 'inbound-full-1', request = 'execution-1') {
  store.observe(parseActivityEvent(JSON.stringify({ request_id: request, trace_id: trace, session_id: 'claude:session', provider: 'claude', model: 'opus' }))!);
}
function appendRequest(db: Db, store: ArchiveStore, capture: CaptureRecord) {
  const event = parseActivityEvent(JSON.stringify({ at: capture.startedAt, request_id: capture.id, trace_id: capture.traceId }))!;
  db.prepare('INSERT INTO requests(day,failed,event) VALUES(?,0,?)').run(capture.startedAt.slice(0, 10), JSON.stringify(event));
  store.observe(event);
}
it('defaults to metadata only, keeps unknown identities unknown and never imports client bodies', () => {
  const { store } = setup();
  observe(store);
  expect(store.detail('inbound-full-1')).toMatchObject({ state: 'missing', reason: 'metadata-only', request: '' });
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record()] });
  expect(store.query({ text: 'needle' }).entries).toEqual([]);
  store.observe({ ...parseActivityEvent('{"request_id":"local","trace_id":"local-trace"}')!, source: 'client-log' });
  expect(store.detail('local-trace')).toBeNull(); expect(store.detail('unknown-id')).toBeNull();
});
it('persists encrypted bodies and FTS, replays atomically, and links multiple execution IDs by full trace', () => {
  const { store, db, file } = setup();
  store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); observe(store); observe(store, 'inbound-full-1', 'execution-2');
  expect(store.detail('inbound-full-1')?.state).toBe('pending');
  const page = { version: 1, epoch: 'epoch-a', dropped: 0, records: [record()] };
  store.ingest(page); store.ingest(page);
  expect(store.query({ text: 'needle', provider: 'claude', model: 'opus', sessionId: 'claude:session' }).entries).toHaveLength(1);
  expect(store.query({ text: 'needle', provider: 'codex' }).entries).toHaveLength(0);
  expect(store.detail('inbound-full-1')?.attempts).toHaveLength(2);
  db.pragma('wal_checkpoint(TRUNCATE)'); db.close();
  expect(readFileSync(file).includes(Buffer.from('needle private prompt'))).toBe(false);
  const reopened = openActivityDb(file, 'ab'.repeat(32)); dbs.push(reopened);
  const restored = new ArchiveStore(reopened);
  expect(restored.query({ text: 'needle' }).entries[0]?.id).toBe('trace:inbound-full-1');
  expect(restored.detail('inbound-full-1')?.captureId).toBe('capture-1');
});
it('deletes body and FTS on expiry, preserving identities independent of reused Activity row IDs', () => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record()] });
  db.exec("INSERT INTO requests VALUES(1,'2020-01-01',0,'{}'); DELETE FROM requests; INSERT INTO requests VALUES(1,'2026-11-05',0,'{}');");
  store.prune(Date.now() + 8 * 86_400_000);
  expect(store.detail('inbound-full-1')).toMatchObject({ state: 'expired', request: '', response: '', bytes: 0 });
  expect(store.query({ text: 'needle' }).entries).toHaveLength(0);
});
it('stores the outcome whether the request row or complete capture arrives first', () => {
  const { store, db } = setup();
  store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  const ingest = (capture: CaptureRecord) => store.ingest({ version: 1, epoch: capture.epoch, dropped: 0, records: [capture] });
  const first = record(1, { response: '{"status":"completed"}' });
  const second = record(2, { response: '{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}' });
  appendRequest(db, store, first);
  ingest(first);
  ingest(second);
  appendRequest(db, store, second);

  const requests = db.prepare('SELECT event FROM requests ORDER BY id').all() as { event: string }[];
  expect(requests.map(({ event }) => JSON.parse(event).outcome)).toEqual([
    { stopReason: 'completed', toolErrors: null, interrupted: null },
    { stopReason: 'max_output_tokens', toolErrors: null, interrupted: null },
  ]);
});
it('backfills an archived outcome before pruning the expired capture', () => {
  const { store, db } = setup();
  store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  const startedAt = new Date();
  startedAt.setUTCDate(startedAt.getUTCDate() - DEFAULT_ARCHIVE_POLICY.retentionDays - 1);
  const capture = record(1, { startedAt: startedAt.toISOString(), response: '{"status":"completed"}' });
  store.ingest({ version: 1, epoch: capture.epoch, dropped: 0, records: [capture] });
  const event = parseActivityEvent(JSON.stringify({ at: capture.startedAt, request_id: capture.id, trace_id: capture.traceId }))!;
  db.prepare('INSERT INTO requests(day,failed,event) VALUES(?,0,?)').run(capture.startedAt.slice(0, 10), JSON.stringify(event));
  db.prepare("DELETE FROM archive_meta WHERE key='outcomeBackfillV2Done'").run();

  store.prune(Date.now(), true);

  const row = db.prepare('SELECT event FROM requests').get() as { event: string };
  expect(JSON.parse(row.event).outcome).toEqual({ stopReason: 'completed', toolErrors: null, interrupted: null });
  expect(db.prepare("SELECT value FROM archive_meta WHERE key='outcomeBackfillV2Done'").get()).toEqual({ value: 'true' });
  expect(store.detail(capture.traceId)?.state).toBe('expired');
});
it.each(['prune', 'clear'])('reads an unvisited capture before dropping its body via %s', (drop) => {
  const { store, db } = setup();
  store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  const firstPageSize = 100;
  const ingest = (capture: CaptureRecord) => store.ingest({ version: 1, epoch: capture.epoch, dropped: 0, records: [capture] });
  for (let sequence = 1; sequence <= firstPageSize; sequence++) ingest(record(sequence));
  const startedAt = new Date();
  startedAt.setUTCDate(startedAt.getUTCDate() - DEFAULT_ARCHIVE_POLICY.retentionDays - 1);
  const capture = record(firstPageSize + 1, { startedAt: startedAt.toISOString(), response: '{"status":"completed"}' });
  ingest(capture);
  const event = parseActivityEvent(JSON.stringify({ at: capture.startedAt, request_id: capture.id, trace_id: capture.traceId }))!;
  db.prepare('INSERT INTO requests(day,failed,event) VALUES(?,0,?)').run(capture.startedAt.slice(0, 10), JSON.stringify(event));
  db.prepare("DELETE FROM archive_meta WHERE key='outcomeBackfillV2Done'").run();

  if (drop === 'clear') store.clear(); else store.prune(Date.now(), true);

  const row = db.prepare('SELECT event FROM requests').get() as { event: string };
  if (drop === 'prune') expect(db.prepare("SELECT value FROM archive_meta WHERE key='outcomeBackfillV2Cursor'").get()).toEqual({ value: String(firstPageSize) });
  expect(JSON.parse(row.event).outcome).toEqual({ stopReason: 'completed', toolErrors: null, interrupted: null });
  expect(store.detail(capture.traceId)).toEqual(drop === 'clear' ? null : expect.objectContaining({ state: 'expired', request: '', response: '', bytes: 0 }));
});
it('stores the outcome when a v2 wire capture completes', () => {
  const { store, db } = setup();
  store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  const start = record(1, {
    event: 'start', state: 'pending', reason: 'capture-open', format: 'http',
    request: '', response: '', responseType: 'application/json', requestBytes: 0, responseBytes: 0, frameCount: 0,
  });
  appendRequest(db, store, start);
  const request = Buffer.from('{}'), response = Buffer.from('{"status":"completed"}');
  const chunk = (direction: 'request' | 'response', body: Buffer) => ({
    direction, offset: 0, data: body.toString('base64'), frame: 0, type: '' as const, at: '', end: false,
  });
  store.ingest({ version: 2, epoch: start.epoch, dropped: 0, records: [
    start,
    { ...start, event: 'data', sequence: 2, requestBytes: request.length, chunk: chunk('request', request) },
    { ...start, event: 'data', sequence: 3, requestBytes: request.length, responseBytes: response.length, chunk: chunk('response', response) },
    {
      ...start, event: 'end', sequence: 4, state: 'complete', reason: 'finalized', requestBytes: request.length, responseBytes: response.length,
      requestSha256: createHash('sha256').update(request).digest('hex'), responseSha256: createHash('sha256').update(response).digest('hex'),
    },
  ] });
  const { event } = db.prepare('SELECT event FROM requests').get() as { event: string };
  expect(JSON.parse(event).outcome).toEqual({ stopReason: 'completed', toolErrors: null, interrupted: null });
});
it('evicts oldest bodies by byte budget, bounds queries and treats keywords as literals', () => {
  const { store } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true, maxBytes: 1024 * 1024 });
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 2, records: [1, 2, 3].map((n) => record(n, { request: 'a'.repeat(250_000), response: 'b'.repeat(250_000) })) });
  expect(store.detail('inbound-full-1')?.state).toBe('complete');
  expect(store.status().storedBytes).toBeLessThanOrEqual(1024 * 1024);
  expect(() => store.query({ text: '" OR * NOT (broken' })).not.toThrow();
  expect(store.query({ state: 'complete' }).entries).toHaveLength(3);
});
it('records gaps/restarts and skips malformed records with a trustworthy cursor', () => {
  const { store } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); observe(store);
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 3, records: [record(4)] });
  expect(store.status()).toMatchObject({ sequence: 4, gaps: 3, dropped: 3 });
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 3, records: [record(5), record(6, { request: 'x'.repeat(CAPTURE_BODY_LIMIT * 4 + 1) }), record(7)] });
  expect(store.status()).toMatchObject({ sequence: 7, rejected: 1 }); expect(store.detail('inbound-full-6')).toBeNull();
  expect(store.detail('inbound-full-7')?.state).toBe('complete');
  store.ingest({ version: 1, epoch: 'epoch-b', dropped: 0, records: [] });
  expect(store.status()).toMatchObject({ sequence: 0, restarts: 1 });
  expect(store.detail('inbound-full-1')?.reason).toBe('proxy-restarted-before-capture');
});
it('rolls back real database errors without advancing the replay cursor', () => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  db.exec("CREATE TRIGGER fail_capture BEFORE INSERT ON archive_entries WHEN NEW.trace_id='inbound-full-2' BEGIN SELECT RAISE(ABORT,'disk write failed'); END");
  expect(() => store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(1), record(2)] })).toThrow('disk write failed');
  expect(store.status().sequence).toBe(0); expect(store.detail('inbound-full-1')).toBeNull();
});
it('indexes JSON escapes and joins Claude/Codex stream deltas and WebSocket fragments', () => {
  const { store } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(1, { request: JSON.stringify({ input: 'first\nsecond\tthird' }), response: 'data: {"delta":{"type":"text_delta","text":"arch"}}\n\ndata: {"delta":{"type":"text_delta","text":"ive"}}\n\n' }), record(2, { frames: [{ index: 1, direction: 'response', at: new Date().toISOString(), type: 'text', truncated: false, payload: '{"delta":"web"}' }, { index: 2, direction: 'response', at: new Date().toISOString(), type: 'text', truncated: false, payload: '{"delta":"socket"}' }] })] });
  expect(store.query({ text: 'second third archive' }).entries).toHaveLength(1);
  expect(store.query({ text: 'websocket' }).entries).toHaveLength(1);
});
it('counts only retained non-empty bodies, keeps empty records out of expiry, and resets diagnostic counters', () => {
  const { store } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  expect(store.status()).toMatchObject({ entries: 0, bodies: 0 });
  observe(store, 'metadata-only-trace');
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 4, records: [record(1), record(2, { request: '', response: '' }), record(3, { state: 'missing', request: '', response: '' })] });
  expect(store.status()).toMatchObject({ entries: 4, bodies: 1 });
  store.prune(Date.now() + 10 * 86_400_000);
  expect(store.detail('inbound-full-3')).toMatchObject({ state: 'missing', bytes: 0 });
  expect(store.status()).toMatchObject({ entries: 4, bodies: 0 });
  store.clear(); expect(store.status()).toMatchObject({ entries: 0, bodies: 0, dropped: 0, gaps: 0, restarts: 0, rejected: 0 });
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 4, records: [] });
  expect(store.status().dropped).toBe(0);
});
it('pages with a durable tuple cursor even after the last displayed row is removed', () => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  const at = Date.now();
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(1, { startedAt: new Date(at - 1000).toISOString() }), record(2, { startedAt: new Date(at).toISOString() })] });
  const first = store.query().entries[0]!; db.prepare('DELETE FROM archive_entries WHERE id=?').run(first.id);
  expect(store.query({ before: archiveCursor(first) }).entries[0]?.traceId).toBe('inbound-full-1');
});
it('clears index and bodies and makes timed-out pending states explicit', () => {
  const { store } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); observe(store);
  store.prune(Date.now() + 11 * 60_000);
  expect(store.detail('inbound-full-1')?.state).toBe('missing');
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record()] }); store.clear();
  expect(store.query({ text: 'needle' }).entries).toEqual([]); expect(store.status().entries).toBe(0);
});

it('round trips thread diffs across gaps, revisions, truncation and UTF-8 cut points', () => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  const requests = ['{"text":"😀alpha海tail"}', '{"text":"😁beta海tail"}', '{"text":"😁beta海', '', '{"text":"new\\nword"}'];
  for (const [i, request] of requests.entries()) {
    observe(store, `diff-trace-${i}`);
    store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(i * 2 + 1, { traceId: `diff-trace-${i}`, request })] });
    expect(store.detail(`diff-trace-${i}`)?.request).toBe(request);
  }
  observe(store, 'diff-trace-0');
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(12, { traceId: 'diff-trace-0', request: 'revision 😀' })] });
  expect(store.detail('diff-trace-0')?.request).toBe('revision 😀');
  expect(store.status()).toMatchObject({ threads: 1, diffFallbacks: 0, gaps: 6 });
  const refs = db.prepare('SELECT detail FROM archive_entries WHERE bytes>0').all() as { detail: string }[];
  for (const r of refs) expect(Array.isArray(JSON.parse(r.detail).request)).toBe(true);
});
it('reuses conversation history between two request edits and preserves both bodies', () => {
  const { store, db } = setup();
  store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  const history = Array.from({ length: 120 }, (_, i) => `Message ${i} contains 海 and 🌊.\n`).join('');
  const first = JSON.stringify({ system: 'first prompt', history, input: 'original tail' });
  const second = JSON.stringify({ system: 'revised prompt', history, input: 'newtail' });
  observe(store); observe(store, 'inbound-full-2');
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(1, { request: first }), record(2, { request: second })] });
  expect(store.detail('inbound-full-1')?.request).toBe(first);
  expect(store.detail('inbound-full-2')?.request).toBe(second);
  expect(store.status().diffFallbacks).toBe(0);

  const detail = db.prepare('SELECT detail FROM archive_entries WHERE trace_id=?');
  const requestRanges = (trace: string) => (JSON.parse((detail.get(trace) as { detail: string }).detail) as PieceDetail).request;
  const original = new Set(requestRanges('inbound-full-1').map(([id]) => id));
  const reused = requestRanges('inbound-full-2').reduce((bytes, [id, , length]) => bytes + (original.has(id) ? length : 0), 0);
  expect(reused).toBeGreaterThanOrEqual(Buffer.byteLength(history));
});
it('indexes only new request text and keeps thread ownership fixed after observe changes', () => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  observe(store); observe(store, 'inbound-full-2');
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(), record(2, { request: '{"input":"needle private prompt plus novelty"}' })] });
  expect(store.query({ text: 'needle' }).entries.map((e) => e.traceId)).toEqual(['inbound-full-1']);
  expect(store.query({ text: 'novelty' }).entries).toHaveLength(1);
  store.observe(parseActivityEvent('{"request_id":"changed","trace_id":"inbound-full-2","session_id":"elsewhere","model":"other"}')!);
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(3, { traceId: 'inbound-full-2', request: 'final' })] });
  expect(store.status().threads).toBe(1);
  expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='archive_search'").get()).toMatchObject({ sql: expect.stringContaining("contentless_delete=1") });
});
it('migrates existing full details in batches and resumes after its persisted cursor', () => {
  const { db } = setup();
  const body = { request: 'legacy 😀', response: 'reply', requestType: '', responseType: '', requestEncoding: '', responseEncoding: '', format: 'http', requestDecoded: false, responseDecoded: false, frames: [] };
  const at = new Date().toISOString();
  db.prepare("DELETE FROM archive_meta WHERE key='piecesMigrated'").run();
  db.transaction(() => { for (let i = 0; i < 19; i++) db.prepare("INSERT INTO archive_entries(id,trace_id,at,state,reason,session_id,model,bytes,detail) VALUES(?,?,?,'complete','','legacy','model',?,?)").run(`trace:legacy-${i.toString().padStart(2, '0')}`, `legacy-${i.toString().padStart(2, '0')}`, at, Buffer.byteLength(JSON.stringify(body)), JSON.stringify(body)); })();
  db.exec(`CREATE TEMP TRIGGER interrupt_migration BEFORE UPDATE OF thread_id ON archive_entries
    WHEN NEW.id='trace:legacy-08' BEGIN SELECT RAISE(ABORT,'migration interrupted'); END`);
  const progress = vi.fn();
  expect(() => new ArchiveStore(db, undefined, progress)).toThrow('migration interrupted');
  db.exec('DROP TRIGGER interrupt_migration');
  expect(db.prepare("SELECT value FROM archive_meta WHERE key='pieceCursor'").get()).toEqual({ value: JSON.stringify([at, 'trace:legacy-07']) });
  expect(progress.mock.calls.map(([state]) => state)).toEqual([
    { state: 'migrating', done: 0, total: 19 },
    { state: 'migrating', done: 8, total: 19 },
  ]);
  progress.mockClear();
  const migrated = new ArchiveStore(db, undefined, progress);
  expect(progress.mock.calls.map(([state]) => state)).toEqual([
    { state: 'migrating', done: 0, total: 11 },
    { state: 'migrating', done: 8, total: 11 },
    { state: 'migrating', done: 11, total: 11 },
    { state: 'idle', done: 11, total: 11 },
  ]);
  expect(migrated.status()).toMatchObject({ bodies: 19, threads: 1, diffFallbacks: 0 });
  expect(migrated.detail('legacy-18')?.request).toBe(body.request);
  expect(migrated.query({ text: 'legacy' }).entries).toHaveLength(1);
  progress.mockClear();
  expect(new ArchiveStore(db, undefined, progress).status().storedBytes).toBe(migrated.status().storedBytes);
  expect(progress).not.toHaveBeenCalled();
});
it('retains the newest complete conversation even when it exceeds the local budget', async () => {
  const { randomBytes } = await import('node:crypto');
  const { store } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true, maxBytes: 1024 * 1024 });
  const noisy = () => randomBytes(350_000).toString('base64'); observe(store); observe(store, 'inbound-full-2');
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(1, { request: noisy(), response: noisy() }), record(2, { request: noisy(), response: noisy() })] });
  expect(store.detail('inbound-full-1')?.state).toBe('complete'); expect(store.detail('inbound-full-2')?.state).toBe('complete');
  expect(store.status()).toMatchObject({ overBudgetThreads: 0, bodies: 2 });
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(3, { traceId: 'inbound-full-2', request: 'tiny' })] });
  expect(store.detail('inbound-full-2')?.request).toBe('tiny');
});

it('falls back to a verified full copy when the proposed ranges rebuild incorrectly', () => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  const badBytes = zstdCompressSync(Buffer.from('incorrect bytes')).toString('hex');
  db.exec(`CREATE TEMP TRIGGER corrupt_first_piece AFTER INSERT ON archive_pieces
    WHEN NOT EXISTS (SELECT 1 FROM archive_pieces WHERE id<NEW.id)
    BEGIN UPDATE archive_pieces SET bytes=x'${badBytes}' WHERE id=NEW.id; END`);
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record()] });
  expect(store.status().diffFallbacks).toBe(1);
  expect(store.detail('inbound-full-1')?.request).toBe(record().request);
});
it('reads fresh piece bytes when a rolled-back insert leaves a reusable ID', () => {
  const { db } = setup();
  const insert = db.prepare('INSERT INTO archive_pieces(bytes) VALUES(?)');
  const put = (text: string) => Number(insert.run(zstdCompressSync(Buffer.from(text))).lastInsertRowid);
  let rolledBackId: number | undefined;
  expect(db.transaction(() => {
    rolledBackId = put('abandoned');
    expect(pieceBytes(db, rolledBackId).toString()).toBe('abandoned');
    throw new Error('roll back piece');
  })).toThrow('roll back piece');

  const id = put('persisted');
  expect(id).toBe(rolledBackId);
  expect(pieceBytes(db, id).toString()).toBe('persisted');
});
it('uses a full copy when the thread base cannot be read', () => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  observe(store); observe(store, 'inbound-full-2');
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record()] });
  db.exec("UPDATE archive_threads SET base='invalid-json'");
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(2, { request: 'replacement 😀' })] });
  expect(store.detail('inbound-full-2')?.request).toBe('replacement 😀');
  expect(store.detail('inbound-full-1')?.request).toBe(record().request);
  expect(store.status().diffFallbacks).toBe(0);
});
it('keeps thread totals exact after bodyless revisions and metadata pruning', () => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  observe(store);
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record()] });
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(2, { traceId: 'inbound-full-1', request: '', response: '' })] });
  const pieces = (db.prepare('SELECT sum(length(bytes)) AS n FROM archive_pieces').get() as { n: number }).n;
  expect(store.status().storedBytes).toBe(pieces);
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(3, { traceId: 'inbound-full-1' })] });
  const allPieces = (db.prepare('SELECT sum(length(bytes)) AS n FROM archive_pieces').get() as { n: number }).n;
  const at = new Date(Date.now() + 1000).toISOString();
  db.transaction(() => {
    const insert = db.prepare("INSERT INTO archive_entries(id,trace_id,at,state,reason) VALUES(?,?,?,'missing','metadata-only')");
    for (let i = 0; i < 20_000; i++) insert.run(`metadata-${i}`, `metadata-${i}`, at);
  })();
  store.prune(Date.now(), true);
  expect(store.status()).toMatchObject({ entries: 20_000, bytes: 0, storedBytes: allPieces });
});

it('does not report migration progress for an empty archive', () => {
  const { db } = setup();
  db.prepare("DELETE FROM archive_meta WHERE key='piecesMigrated'").run();
  const progress = vi.fn();
  migratePieces(db, progress);
  expect(progress).not.toHaveBeenCalled();
});

it('validates per-side cuts and preserves complete versus legacy metadata', () => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(1, { request: 'headtail', requestCut: { offset: 4, omitted: 20 }, responseCut: null }), record(2, { request: 'headtail', requestCut: { offset: 9, omitted: null } }), record(3, { requestCut: { offset: 1, omitted: -1 } })] });
  expect(store.status().rejected).toBe(2);
  expect(store.detail('inbound-full-1')).toMatchObject({ request: 'headtail', requestCut: { offset: 4, omitted: 20 }, responseCut: null });
  db.prepare("UPDATE archive_entries SET detail=json_remove(detail,'$.requestCut','$.responseCut') WHERE trace_id=?").run('inbound-full-1');
  expect(store.detail('inbound-full-1')?.requestCut).toBeUndefined();
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(4, { requestCut: { offset: 0, omitted: null } })] });
  expect(store.detail('inbound-full-4')?.requestCut).toEqual({ offset: 0, omitted: null });
  // An older proxy sends no cut fields: they stay absent, so the inspector applies the legacy start-only test.
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(5, { request: 'old proxy' })] });
  expect(store.detail('inbound-full-5')).toMatchObject({ request: 'old proxy' });
  expect(store.detail('inbound-full-5')).not.toHaveProperty('requestCut');
  expect(store.detail('inbound-full-5')).not.toHaveProperty('responseCut');
});
it('diffs frame snapshots across websocket revisions with bounded growth', () => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  const frames: NonNullable<CaptureRecord['frames']> = [];
  for (let n = 1; n <= 20; n++) {
    frames.push({ index: n, direction: 'response', at: new Date().toISOString(), type: 'text', truncated: false, payload: Array.from({ length: 200 }, (_, i) => `${n}:${i}`).join(',') });
    store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(n, { traceId: 'websocket-revisions', format: 'websocket', request: '', response: frames.map((f) => f.payload).join('\n'), frames: [...frames] })] });
    expect(store.detail('websocket-revisions')?.frames).toEqual(frames);
  }
  const logical = Buffer.byteLength(JSON.stringify(frames));
  const pieces = db.prepare('SELECT bytes FROM archive_pieces').all() as { bytes: Buffer }[];
  expect(pieces.reduce((n, p) => n + zstdDecompressSync(p.bytes).length, 0)).toBeLessThan(logical * 3);
  expect(store.status().diffFallbacks).toBe(0);
});

it('chains request dictionaries through previous revision pieces and rebuilds every HTTP entry exactly', () => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  let previous: number[] = [];
  const saved: { refs: PieceDetail; request: string; response: string }[] = [];
  for (const sequence of [1, 2, 3]) {
    const capture = record(sequence, { request: `{"input":"revision ${sequence} with response text"}`, response: `response text ${sequence}` });
    observe(store, capture.traceId, `execution-${sequence}`);
    const before = (db.prepare('SELECT coalesce(max(id),0) AS id FROM archive_pieces').get() as { id: number }).id;
    store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [capture] });
    const refs = JSON.parse((db.prepare('SELECT detail FROM archive_entries WHERE trace_id=?').get(capture.traceId) as { detail: string }).detail) as PieceDetail;
    const created = db.prepare('SELECT id,dict FROM archive_pieces WHERE id>? ORDER BY id').all(before) as { id: number; dict: string | null }[];
    expect(created).toHaveLength(3);
    expect(created[0]!.dict).toBe(sequence === 1 ? null : JSON.stringify(previous));
    expect(created.slice(1).every((piece) => piece.dict === null)).toBe(true);
    expect((db.prepare('SELECT dict FROM archive_threads WHERE id=?').get(refs.thread) as { dict: string }).dict).toBe(JSON.stringify(created.map((piece) => piece.id)));
    previous = created.map((piece) => piece.id);
    saved.push({ refs, request: capture.request, response: capture.response });
  }
  for (const { refs, request, response } of saved) expect(rebuild(db, refs)).toMatchObject({ request, response, frames: [] });
  const latestRequest = saved.at(-1)!.refs.request.map(([id]) => id);
  expect(pieceClosure(db, latestRequest).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

it.each([0, 6 * 1024])('reuses front unchanged history after a %i-byte revised system prompt with a large replaced tail', (promptBytes) => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  const padA = 'a'.repeat(promptBytes);
  const padB = 'b'.repeat(promptBytes);
  const history = Array.from({ length: 256 }, (_, i) => `history-line-${i.toString().padStart(3, '0')}-shared-content-`).join('');
  const tailA = Array.from({ length: 2_500 }, (_, i) => `tool-alpha-${i.toString().padStart(4, '0')}-output-payload-`).join('');
  const tailB = Array.from({ length: 2_500 }, (_, i) => `tool-bravo-${i.toString().padStart(4, '0')}-replaced-result-`).join('');
  const req1 = `{"system":"prompt v1 ${padA}","history":"${history}","tool":"${tailA}"}`;
  const req2 = `{"system":"prompt v2 ${padB}","history":"${history}","tool":"${tailB}"}`;
  observe(store, 'front-reuse-1', 'exec-1');
  observe(store, 'front-reuse-2', 'exec-2');
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(1, { traceId: 'front-reuse-1', request: req1 })] });
  const firstRefs = JSON.parse((db.prepare('SELECT detail FROM archive_entries WHERE trace_id=?').get('front-reuse-1') as { detail: string }).detail) as PieceDetail;
  const firstPieceIds = new Set(firstRefs.request.map(([id]) => id));
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record(2, { traceId: 'front-reuse-2', request: req2 })] });
  const secondRefs = JSON.parse((db.prepare('SELECT detail FROM archive_entries WHERE trace_id=?').get('front-reuse-2') as { detail: string }).detail) as PieceDetail;
  const reusedBytes = secondRefs.request.filter(([id]) => firstPieceIds.has(id)).reduce((sum, [, , len]) => sum + len, 0);
  expect(reusedBytes).toBeGreaterThanOrEqual(Buffer.byteLength(history));
  expect(store.detail('front-reuse-2')?.request).toBe(req2);
});
