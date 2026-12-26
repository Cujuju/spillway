import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { CAPTURE_BODY_LIMIT, CAPTURE_CHUNK_BYTES, DEFAULT_ARCHIVE_POLICY, type CaptureRecord } from '@shared/archive';
import { openActivityDb, type Db } from './activityDb';
import { queryPlan, traceActivitySql } from './activitySql.fixture';
import { ArchiveStore } from './archiveStore';
import { pieceBytes } from './archivePieces';
import { parseActivityEvent } from './sse';
import { connect, dbs, setup, stream, ingest } from './archiveStreams.fixture';

function appendRequest(db: Db, archive: ArchiveStore, capture: CaptureRecord, upstreamId?: string): void {
  const event = parseActivityEvent(JSON.stringify({
    at: capture.startedAt, request_id: upstreamId ?? capture.id, trace_id: capture.traceId, upstream_id: upstreamId,
  }))!;
  db.prepare('INSERT INTO requests(day,failed,event) VALUES(?,0,?)').run(capture.startedAt.slice(0, 10), JSON.stringify(event));
  archive.observe(event);
}

it('stores the outcome from HTTP bodies beyond the preview limit', () => {
  const { db, archive } = setup(), text = 'x'.repeat(CAPTURE_BODY_LIMIT);
  const request = Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'tool_result', content: text, is_error: true }] }] }));
  const response = gzipSync(JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn' }));
  const records = stream(request, response).map((r) => ({ ...r, path: '/v1/messages', responseEncoding: 'gzip' }));
  appendRequest(db, archive, records[0]!);
  ingest(archive, records);

  const { event } = db.prepare('SELECT event FROM requests').get() as { event: string };
  expect(JSON.parse(event).outcome).toEqual({ stopReason: 'end_turn', toolErrors: 1, interrupted: false });
});

it('stores WebSocket outcomes only on rows matching each terminal response ID', () => {
  const { db, archive } = setup(), create = Buffer.from('{"type":"response.create"}');
  const completed = Buffer.from(JSON.stringify({ type: 'response.completed', response: {
    id: 'resp_first', status: 'completed', output_text: 'x'.repeat(CAPTURE_CHUNK_BYTES),
  } }));
  const incomplete = Buffer.from('{"type":"response.incomplete","response":{"id":"resp_second","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}');
  const failed = Buffer.from('{"type":"response.failed","response":{"id":"resp_failed","status":"failed"}}');
  const records = stream(Buffer.concat([create, create, create]), Buffer.concat([completed, incomplete, failed]), { messages: [
    ['request', create], ['response', completed], ['request', create], ['response', incomplete],
    ['request', create], ['response', failed],
  ] });
  for (const id of ['resp_second', 'resp_unknown', 'resp_first', 'resp_failed']) appendRequest(db, archive, records[0]!, id);
  db.prepare("UPDATE requests SET failed=1,event=json_set(event,'$.failed',json('true')) WHERE json_extract(event,'$.upstreamId')=?").run('resp_failed');
  ingest(archive, records);

  const rows = db.prepare('SELECT event FROM requests ORDER BY id').all() as { event: string }[];
  expect(rows.map(({ event }) => JSON.parse(event).outcome)).toEqual([
    { stopReason: 'max_output_tokens', toolErrors: null, interrupted: null },
    undefined,
    { stopReason: 'completed', toolErrors: null, interrupted: null },
    { stopReason: 'failed', toolErrors: null, interrupted: null },
  ]);
});

it('stores a finished WebSocket turn outcome when the capture ends partial', () => {
  const { db, archive } = setup(), create = Buffer.from('{"type":"response.create"}');
  const completed = Buffer.from('{"type":"response.completed","response":{"id":"resp_finished","status":"completed"}}');
  const records = stream(create, completed, { messages: [['request', create], ['response', completed]] });
  records.at(-1)!.state = 'partial';
  appendRequest(db, archive, records[0]!, 'resp_finished');
  ingest(archive, records);

  expect(archive.detail(records[0]!.traceId)?.state).toBe('partial');
  const { event } = db.prepare('SELECT event FROM requests').get() as { event: string };
  expect(JSON.parse(event).outcome?.stopReason).toBe('completed');
});

it('stores a finished WebSocket turn outcome when a journal reset orphans the capture', () => {
  const { db, archive } = setup(), create = Buffer.from('{"type":"response.create"}');
  const completed = Buffer.from('{"type":"response.completed","response":{"id":"resp_finished","status":"completed"}}');
  const records = stream(create, completed, { messages: [['request', create], ['response', completed]] }).slice(0, -1);
  appendRequest(db, archive, records[0]!, 'resp_finished');
  ingest(archive, records);
  archive.ingest({ version: 2, epoch: 'next-epoch', dropped: 0, records: [] });

  expect(archive.detail(records[0]!.traceId)?.state).toBe('partial');
  const { event } = db.prepare('SELECT event FROM requests').get() as { event: string };
  expect(JSON.parse(event).outcome?.stopReason).toBe('completed');
});

it('stores finished turns of an open WebSocket before clearing bodies', () => {
  const { db, archive } = setup(), create = Buffer.from('{"type":"response.create"}');
  const completed = Buffer.from('{"type":"response.completed","response":{"id":"resp_finished","status":"completed"}}');
  const records = stream(create, completed, { messages: [['request', create], ['response', completed]] }).slice(0, -1);
  appendRequest(db, archive, records[0]!, 'resp_finished');
  ingest(archive, records);
  expect(archive.detail(records[0]!.traceId)?.state).toBe('pending');
  archive.clear();

  const { event } = db.prepare('SELECT event FROM requests').get() as { event: string };
  expect(JSON.parse(event).outcome?.stopReason).toBe('completed');
});

function wireBytes(db: Db, direction: string): Buffer {
  return Buffer.concat((db.prepare('SELECT piece_id FROM archive_wire WHERE direction=? ORDER BY sequence').all(direction) as { piece_id: number | null }[]).map((r) => r.piece_id === null ? Buffer.alloc(0) : pieceBytes(db, r.piece_id)));
}
it('stores complete binary bodies beyond the old cap in encrypted bounded pieces', () => {
  const { db, archive, file } = setup(), request = randomBytes(CAPTURE_BODY_LIMIT + CAPTURE_CHUNK_BYTES), response = Buffer.from([0xff, 0, 0xfe]);
  const records = stream(request, response); ingest(archive, records); ingest(archive, records);
  expect(wireBytes(db, 'request').equals(request)).toBe(true); expect(wireBytes(db, 'response').equals(response)).toBe(true);
  expect(archive.detail('trace-wire-complete')).toMatchObject({ state: 'complete', previewOnly: true });
  for (const row of db.prepare('SELECT id FROM archive_pieces').all() as { id: number }[]) expect(pieceBytes(db, row.id).length).toBeLessThanOrEqual(CAPTURE_CHUNK_BYTES);
  db.pragma('wal_checkpoint(TRUNCATE)'); expect(readFileSync(file).includes(request.subarray(0, 256))).toBe(false);
});
it('retains more than 128 binary WebSocket messages without replacing bytes', () => {
  const { db, archive } = setup(), request = Buffer.from('request'), response = randomBytes(300 * 9);
  ingest(archive, stream(request, response, { messages: 300 }));
  expect(wireBytes(db, 'response').equals(response)).toBe(true);
  expect(db.prepare('SELECT count(DISTINCT frame_index) AS n FROM archive_wire').get()).toEqual({ n: 301 });
  expect(archive.detail('trace-wire-complete')?.state).toBe('complete');
});
it('preserves compressed wire bytes while showing a decoded small preview', () => {
  const { db, archive } = setup(), request = gzipSync(Buffer.from('{"input":"compressed request"}'));
  ingest(archive, stream(request, Buffer.from('ok'), { encoding: 'gzip' }));
  expect(wireBytes(db, 'request').equals(request)).toBe(true);
  expect(archive.detail('trace-wire-complete')).toMatchObject({ request: '{"input":"compressed request"}', requestDecoded: true, state: 'complete' });
});
it('accepts the HTTP response body of a failed WebSocket upgrade', () => {
  const { archive } = setup(), records = stream(Buffer.alloc(0), Buffer.from('bad upgrade'));
  records[0]!.format = 'websocket';
  ingest(archive, records);
  expect(archive.detail('trace-wire-complete')).toMatchObject({ state: 'complete', format: 'http', response: 'bad upgrade' });
});
it('finalizes orphaned pending wire captures when a different journal epoch appears', () => {
  const { archive } = setup(); ingest(archive, stream(Buffer.from('abc'), Buffer.from('def')).slice(0, 2));
  archive.ingest({ version: 2, epoch: 'replacement-epoch', dropped: 0, records: [] });
  expect(archive.detail('trace-wire-complete')).toMatchObject({ state: 'partial', reason: 'capture-journal-reset' });
});
it('indexes message continuation lookups and accounts for a multi-page capture incrementally', () => {
  const { db, archive, key } = setup();
  const messages = 20, request = Buffer.from('x'), response = randomBytes(messages);
  const records = stream(request, response, { messages });
  // Finalization counts all frames once. Trace the open capture across page boundaries.
  const { reads, writes } = traceActivitySql(db, key, (traced) => ingest(connect(traced).archive, records.slice(0, -1)));
  const chunkReads = [...reads, ...writes].filter((sql) => /\b(?:FROM|JOIN)\s+archive_(?:pieces|wire)\b/i.test(sql));
  expect(chunkReads).toHaveLength(records.filter((record) => record.event === 'data').length);
  for (const sql of chunkReads) {
    expect(sql).not.toMatch(/\b(?:sum|total|count)\s*\(/i);
    expect(sql).toMatch(/\bLIMIT\s+1(?:\.0+)?\s*$/i);
    expect(queryPlan(db, sql)).toEqual([expect.stringContaining('archive_wire_frame (entry_id=? AND frame_index=?)')]);
  }
  const expectTotals = () => {
    const totals = db.prepare('SELECT coalesce((SELECT sum(length(bytes)) FROM archive_pieces),0)+(SELECT sum(stored_bytes) FROM archive_entries) AS bytes').get() as { bytes: number };
    expect(archive.status()).toMatchObject({ storedBytes: totals.bytes, bytes: request.length + response.length });
  };
  expectTotals();
  ingest(archive, records.slice(-1));
  expect(wireBytes(db, 'response').equals(response)).toBe(true);
  expectTotals();
});
const searchHits = (archive: ArchiveStore, text: string) => archive.query({ text }).entries.length;
const REPLY = Buffer.from(['zeb', 'rafish', ' caf\u00e9 \"quoted\" ending'].map((delta) => `data: ${JSON.stringify({ type: 'response.output_text.delta', delta })}\n\n`).join(''));

it.each([0.5, 2.5, 4.5])('finds the streamed reply and the prompt of a %d MiB request', (mib) => {
  const { archive } = setup();
  const request = Buffer.from(JSON.stringify({ input: [{ role: 'user', content: `opening\nquestion ${'filler text '.repeat(mib * 1024 * 1024 / 12)}` }] }));
  ingest(archive, stream(request, REPLY));
  for (const text of ['zebrafish', 'ending', 'caf\u00e9', 'opening', 'question', '"role":"user"']) expect(searchHits(archive, text), text).toBe(1);
});

it('keeps the prompt searchable next to a reply longer than the index limit', () => {
  const { archive } = setup();
  ingest(archive, stream(Buffer.from('{"input":"opening question"}'), Buffer.concat([REPLY, Buffer.from('data: {"delta":"filler text"}\n\n'.repeat(200_000))])));
  expect(searchHits(archive, 'question')).toBe(1); expect(searchHits(archive, 'zebrafish')).toBe(1);
});

it('removes entries indexed with other text by an earlier version', () => {
  const { archive, db } = setup();
  ingest(archive, stream(Buffer.from('{"input":"opening question"}'), REPLY));
  const { search_key: key } = db.prepare('SELECT search_key FROM archive_entries').get() as { search_key: number };
  db.prepare('DELETE FROM archive_search WHERE rowid=?').run(key);
  db.prepare('INSERT INTO archive_search(rowid,text) VALUES(?,?)').run(key, 'earlier text earlier text');
  expect(searchHits(archive, 'earlier')).toBe(1);
  archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  archive.prune(Date.now() + 30 * 86_400_000, true);
  expect(db.prepare("SELECT count(*) AS n FROM archive_search WHERE archive_search MATCH 'earlier'").get()).toEqual({ n: 0 });
  db.exec("INSERT INTO archive_search(archive_search) VALUES('integrity-check')");
});

it('compiles no SQL for each further WebSocket message', () => {
  const { archive, db } = setup(), body = randomBytes(40 * 300);
  const records = stream(Buffer.alloc(0), body, { messages: 40 });
  ingest(archive, records.slice(0, 8));
  const prepare = vi.spyOn(db, 'prepare');
  ingest(archive, records.slice(8, 40));
  expect(prepare.mock.calls.map(([sql]) => sql)).toEqual([]);
});

it('rolls back invalid offsets, gaps and terminal digests before acknowledging the cursor', () => {
  const { db, archive } = setup(), records = stream(Buffer.from('abc'), Buffer.from('def'));
  ingest(archive, records.slice(0, 1));
  const bad = { ...records[1]!, chunk: { ...records[1]!.chunk!, offset: 1 } };
  expect(() => ingest(archive, [bad])).toThrow(/offset/); expect(archive.status().sequence).toBe(1); expect(wireBytes(db, 'request').length).toBe(0);
  expect(() => ingest(archive, [records[2]!])).toThrow(/gap/); ingest(archive, records.slice(1, -1));
  expect(() => ingest(archive, [{ ...records.at(-1)!, requestSha256: createHash('sha256').update('wrong').digest('hex') }])).toThrow(/digest/);
  expect(archive.detail('trace-wire-complete')?.state).toBe('pending'); ingest(archive, records.slice(-1));
  expect(archive.detail('trace-wire-complete')?.state).toBe('complete');
});
it('synchronizes capture commits without changing ordinary Activity durability', () => {
  const { db } = setup(), modes: number[] = [];
  const archive = new ArchiveStore(db, { append: () => modes.push(Number(db.pragma('synchronous', { simple: true }))) });
  const normal = Number(db.pragma('synchronous', { simple: true }));
  ingest(archive, stream(Buffer.from('abc'), Buffer.from('def')));
  expect([...new Set(modes)]).toEqual([2]); expect(Number(db.pragma('synchronous', { simple: true }))).toBe(normal);
  expect(() => db.transaction(() => ingest(archive, stream(Buffer.from('abc'), Buffer.from('def'))))()).toThrow('durable outer transaction');
});
it('fences late pages after an offline local deletion', () => {
  const { archive } = setup(), records = stream(Buffer.from('abc'), Buffer.from('def'));
  ingest(archive, records); archive.clear();
  expect(() => ingest(archive, records)).toThrow('deletion is pending'); expect(archive.status().entries).toBe(0);
  archive.clearAcknowledged(); ingest(archive, records); expect(archive.status().entries).toBe(0);
});
it('resumes an open stream after a worker restart and imports already-captured bytes when recording is disabled', () => {
  const { db, archive, file, key } = setup(), records = stream(Buffer.from('abc'), Buffer.from('def'));
  ingest(archive, records.slice(0, 2)); db.close();
  const reopened = openActivityDb(file, key); dbs.push(reopened);
  const restored = new ArchiveStore(reopened); restored.setPolicy(DEFAULT_ARCHIVE_POLICY);
  ingest(restored, records.slice(2)); expect(restored.detail('trace-wire-complete')).toMatchObject({ request: 'abc', response: 'def', state: 'complete' });
});

it('indexes prune queries, evicts thread pieces directly, and pauses missing-capture timeouts while draining a backlog', () => {
  const { db, archive } = setup();
  const threadPlan = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM archive_threads ORDER BY last_at,id LIMIT 1').all() as { detail: string }[];
  expect(threadPlan.some((p) => p.detail.includes('archive_threads_last_at'))).toBe(true);
  const pendingPlan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM archive_entries WHERE state='pending' AND at < ?").all(new Date().toISOString()) as { detail: string }[];
  expect(pendingPlan.some((p) => p.detail.includes('archive_entries_pending'))).toBe(true);
  const outboxPlan = db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM clickhouse_outbox WHERE trace_id=? AND content IS NOT NULL').all('trace-1') as { detail: string }[];
  expect(outboxPlan.some((p) => p.detail.includes('clickhouse_outbox_trace'))).toBe(true);

  const backlogAt = new Date(Date.now() - 20 * 60_000).toISOString();
  const backlog = stream(Buffer.alloc(CAPTURE_CHUNK_BYTES * 2, 0x61), Buffer.from('ok')).map((r) => ({ ...r, startedAt: backlogAt }));
  // Observe a newer trace before its capture arrives; while draining full v2 pages it must not be settled as missing.
  archive.observe(parseActivityEvent(JSON.stringify({
    request_id: 'req-newer', trace_id: 'trace-newer-pending', session_id: 'sess-1', provider: 'claude', model: 'opus', at: backlogAt,
  }))!);
  archive.ingestBatch([{ version: 2, epoch: 'wire-epoch', dropped: 0, records: backlog.slice(0, 4) }]);
  archive.prune(Date.now(), true);
  expect(archive.detail('trace-newer-pending')?.state).toBe('pending');

  // An errored empty v2 journal read must not be treated as caught up, but a producer write warning on a short read does settle.
  archive.ingestBatch([{ version: 2, epoch: 'wire-epoch', dropped: 0, error: 'Capture journal read failed', records: [] }]);
  archive.prune(Date.now(), true);
  expect(archive.detail('trace-newer-pending')?.state).toBe('pending');

  // A short final page (even with a producer write warning) settles genuinely missing traces; late captures still recover them.
  archive.ingestBatch([{ version: 2, epoch: 'wire-epoch', dropped: 0, error: 'Capture storage write failed; a transaction may be incomplete', records: backlog.slice(4) }]);
  archive.prune(Date.now(), true);
  expect(archive.detail('trace-wire-complete')).toMatchObject({ state: 'complete', response: 'ok' });
  expect(archive.detail('trace-newer-pending')).toMatchObject({ state: 'missing', reason: 'capture-unavailable-or-interrupted' });

  const recovery = stream(Buffer.from('recovered-req'), Buffer.from('recovered-res')).map((r, i) => ({
    ...r, id: 'capture-recovered', traceId: 'trace-newer-pending', sequence: backlog.length + i + 1,
  }));
  archive.ingestBatch([{ version: 2, epoch: 'wire-epoch', dropped: 0, records: recovery }]);
  expect(archive.detail('trace-newer-pending')).toMatchObject({ state: 'complete', request: 'recovered-req', response: 'recovered-res' });
});

it('keeps finished bodies while open captures alone exceed the byte budget', () => {
  const { archive } = setup(), budget = 1024 * 1024;
  archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true, maxBytes: budget });
  const finished = stream(Buffer.from('{"input":"hi"}'), randomBytes(64 * 1024));
  ingest(archive, finished);
  const open = stream(Buffer.from('{"input":"long"}'), randomBytes(2 * budget)).map((r) => ({ ...r, id: 'capture-open', traceId: 'trace-open', sequence: r.sequence + finished.length }));
  ingest(archive, open.slice(0, -1));
  expect(archive.detail('trace-wire-complete')?.state).toBe('complete');
  expect(archive.status().openBytes).toBeGreaterThan(budget);
  // Once finished, the capture counts against the budget; the newest thread is always kept.
  ingest(archive, open.slice(-1)); archive.prune(Date.now(), true);
  expect(archive.status().openBytes).toBe(0);
  expect(archive.detail('trace-wire-complete')?.state).toBe('expired');
  expect(archive.detail('trace-open')?.state).toBe('complete');
});
