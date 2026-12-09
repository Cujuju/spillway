import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { DEFAULT_ARCHIVE_POLICY, type CaptureRecord } from '@shared/archive';
import { ArchiveStore } from './archiveStore';
import { migratePieces, pieceBytes, pieceClosure, rebuild, type PieceDetail } from './archivePieces';
import { parseActivityEvent } from './sse';
import { setup, record, observe } from './archiveStore.fixture';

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
  expect(db.prepare('SELECT count(DISTINCT thread_id) AS n FROM archive_entries WHERE bytes>0').get()).toEqual({ n: 1 });
  // Conversations follow the session, so the moved exchange counts on its own.
  expect(store.status().threads).toBe(2);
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
  // The body entry is exempt from the metadata cap; one body-less row goes instead.
  expect(store.status()).toMatchObject({ entries: 20_000, bodies: 1 });
  const { entryBytes } = db.prepare('SELECT sum(stored_bytes) AS entryBytes FROM archive_entries').get() as { entryBytes: number };
  expect(store.status().storedBytes).toBe(allPieces + entryBytes);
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
