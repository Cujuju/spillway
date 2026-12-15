import { createHash, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { CAPTURE_CHUNK_BYTES } from '@shared/archive';
import { CLICKHOUSE_BATCH_BYTES, DEFAULT_CLICKHOUSE_CONFIG } from '@shared/clickhouse';
import { startDemoClickHouse } from '../../scripts/demo/clickhouse.mts';
import type { Db } from './activityDb';
import { CDC_PRUNE_SLICE_ROWS, chunkBytes, internCdcChunk, pruneSentCdcChunks } from './clickhouseCdc';
import { CDC_PIECE_THREAD, CLICKHOUSE_CDC_WIRE, CLICKHOUSE_CDC_WIRE_VERSION, cdcWireContent, type CdcFrameBoundary } from './clickhouseWire';
import { servers, setup, wireStream, capturePages, ingest, makeUploader } from './clickhouseCdc.fixture';

const OLD_CDC_AT = '2025-01-01T00:00:00.000Z';
const CDC_CUTOFF = '2025-01-02T00:00:00.000Z';

it('evicts old sent chunks and re-interns recurring bytes under a new id', () => {
  const { db } = setup();
  const raw = Buffer.from('recurring bytes');
  const [oldId] = internCdcChunk(db, raw, OLD_CDC_AT);
  const [unsentId] = internCdcChunk(db, Buffer.from('unsent bytes'), OLD_CDC_AT);
  const [recentId] = internCdcChunk(db, Buffer.from('recent bytes'), CDC_CUTOFF);
  db.prepare('UPDATE clickhouse_cdc_chunks SET sent=1, bytes=NULL WHERE id IN (?,?)').run(oldId, recentId);
  const chunk = db.prepare('SELECT sent, bytes IS NOT NULL AS hasBytes FROM clickhouse_cdc_chunks WHERE id=?');

  Array.from(pruneSentCdcChunks(db, CDC_CUTOFF));

  expect(chunk.get(oldId)).toBeUndefined();
  expect(chunk.get(unsentId)).toEqual({ sent: 0, hasBytes: 1 });
  expect(chunk.get(recentId)).toEqual({ sent: 1, hasBytes: 0 });
  const [newId] = internCdcChunk(db, raw, CDC_CUTOFF);
  expect(newId).toBeGreaterThan(oldId);
  expect(chunk.get(newId)).toEqual({ sent: 0, hasBytes: 1 });
});

it('preserves old sent chunks still referenced by queued capture facts', () => {
  const { db, archive, exporter } = setup();
  exporter.configure({ ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, includeBodies: true, endpoint: 'http://127.0.0.1:8123' });
  exporter.prepare();

  const raw = Buffer.from('queued CDC bytes');
  const [id] = internCdcChunk(db, raw, OLD_CDC_AT);
  ingest(archive, wireStream('cap-queued', 'trace-cdc-queued', 1, raw, Buffer.alloc(0)));
  // A pieces-only acknowledgment leaves the fact queued.
  db.prepare('UPDATE clickhouse_cdc_chunks SET sent=1, bytes=NULL WHERE id=?').run(id);

  Array.from(pruneSentCdcChunks(db, CDC_CUTOFF));

  expect(db.prepare('SELECT sent FROM clickhouse_cdc_chunks WHERE id=?').get(id)).toEqual({ sent: 1 });
  expect(exporter.prepare()?.facts).toContain('"kind":"capture-chunk"');
});

it('evicts an unreferenced chunk with 600 capture facts queued', () => {
  const { db, exporter } = setup();
  exporter.configure({ ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, includeBodies: true, endpoint: 'http://127.0.0.1:8123' });
  const [id] = internCdcChunk(db, Buffer.from('unreferenced old bytes'), OLD_CDC_AT);
  db.prepare('UPDATE clickhouse_cdc_chunks SET sent=1, bytes=NULL WHERE id=?').run(id);
  const queuedBytes = Buffer.from('queued bytes');
  const [queuedId] = internCdcChunk(db, queuedBytes, CDC_CUTOFF);
  const content = cdcWireContent(CDC_PIECE_THREAD, [[queuedId, queuedBytes.length]]);
  const queuedFactCount = 600;
  for (let index = 0; index < queuedFactCount; index++) {
    exporter.append({ kind: 'capture-chunk', traceId: 'trace-cdc-backlog', at: CDC_CUTOFF, captureState: 'complete', record: {}, content });
  }

  Array.from(pruneSentCdcChunks(db, CDC_CUTOFF));
  expect(db.prepare('SELECT sent FROM clickhouse_cdc_chunks WHERE id=?').get(id)).toBeUndefined();
});

function seedPruneSlice(db: Db, leadingAt = OLD_CDC_AT, leadingRows = CDC_PRUNE_SLICE_ROWS) {
  return db.transaction(() => {
    for (let index = 0; index < leadingRows; index++) {
      internCdcChunk(db, Buffer.from(`leading bytes ${index}`), leadingAt);
    }
    const last = internCdcChunk(db, Buffer.from('last old bytes'), OLD_CDC_AT);
    db.exec('UPDATE clickhouse_cdc_chunks SET sent=1, bytes=NULL');
    return last;
  })();
}

it('prunes at most one slice of eligible chunks in id order per step', () => {
  const { db } = setup();
  const [lastId] = seedPruneSlice(db);
  const chunks = db.prepare('SELECT id FROM clickhouse_cdc_chunks');

  const prune = pruneSentCdcChunks(db, CDC_CUTOFF);
  expect(prune.next().done).toBe(false);
  expect(chunks.all()).toEqual([{ id: lastId }]);
  Array.from(prune);
  expect(chunks.all()).toEqual([]);
});

it('yields after scanning an id window containing only recent sent chunks', () => {
  const { db } = setup();
  const [expiredId] = seedPruneSlice(db, CDC_CUTOFF, CDC_PRUNE_SLICE_ROWS + 1);
  const chunk = db.prepare('SELECT id FROM clickhouse_cdc_chunks WHERE id=?');
  const prune = pruneSentCdcChunks(db, CDC_CUTOFF);

  expect(prune.next().done).toBe(false);
  expect(chunk.get(expiredId)).toEqual({ id: expiredId });
  Array.from(prune);
  expect(chunk.get(expiredId)).toBeUndefined();
});

it('yields while pinning queued facts across pages before deleting more chunks', () => {
  const { db, exporter } = setup();
  exporter.configure({ ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, includeBodies: true, endpoint: 'http://127.0.0.1:8123' });
  const last = seedPruneSlice(db);
  const [unreferencedId] = internCdcChunk(db, Buffer.from('unreferenced old bytes'), OLD_CDC_AT);
  db.prepare('UPDATE clickhouse_cdc_chunks SET sent=1, bytes=NULL WHERE id=?').run(unreferencedId);
  const chunks = db.prepare('SELECT id FROM clickhouse_cdc_chunks');
  const prune = pruneSentCdcChunks(db, CDC_CUTOFF);

  expect(prune.next().done).toBe(false);
  const queuedFactCount = 9;
  for (let index = 0; index < queuedFactCount; index++) {
    const content = cdcWireContent(CDC_PIECE_THREAD, index === queuedFactCount - 1 ? [last] : []);
    exporter.append({ kind: 'capture-chunk', traceId: 'trace-cdc-between-slices', at: CDC_CUTOFF, captureState: 'complete', record: {}, content });
  }
  prune.next();
  prune.next();
  expect(chunks.all()).toEqual([{ id: last[0] }, { id: unreferencedId }]);
  Array.from(prune);

  expect(chunks.all()).toEqual([{ id: last[0] }]);
});

it('seeks across pruned id ranges instead of stepping through each slice of them', () => {
  const { db } = setup();
  const [first] = internCdcChunk(db, Buffer.from('first old bytes'), OLD_CDC_AT);
  // Earlier prunes left a gap of this many ids before the next live chunk.
  const prunedIds = CDC_PRUNE_SLICE_ROWS * 100;
  db.prepare("UPDATE sqlite_sequence SET seq = seq + ? WHERE name = 'clickhouse_cdc_chunks'").run(prunedIds);
  const [last] = internCdcChunk(db, Buffer.from('last old bytes'), OLD_CDC_AT);
  expect(last - first).toBeGreaterThan(prunedIds);
  db.exec('UPDATE clickhouse_cdc_chunks SET sent=1, bytes=NULL');

  const steps = Array.from(pruneSentCdcChunks(db, CDC_CUTOFF)).length;
  expect(steps).toBeLessThan(prunedIds / CDC_PRUNE_SLICE_ROWS);
  expect(db.prepare('SELECT count(*) AS n FROM clickhouse_cdc_chunks').get()).toEqual({ n: 0 });
});

it('stops pruning when incremental vacuum cannot free any pages', () => {
  const { db } = setup();
  db.pragma('auto_vacuum = NONE');
  db.exec('VACUUM');
  db.exec('CREATE TABLE vacuum_probe (id INTEGER PRIMARY KEY); DROP TABLE vacuum_probe');

  expect(db.pragma('freelist_count', { simple: true })).toBeGreaterThan(0);
  expect(pruneSentCdcChunks(db, CDC_CUTOFF).next().done).toBe(true);
});

it('deduplicates shared request context across captures, frees local chunk bytes on ack, and reconstructs byte-exact', async () => {
  const { db, archive, exporter } = setup();
  const fake = await startDemoClickHouse();
  servers.push(fake);
  exporter.configure({ ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, includeBodies: true, endpoint: fake.endpoint });
  exporter.prepare();

  const sharedHistory = randomBytes(180 * 1024);
  const turn1Req = Buffer.concat([sharedHistory, Buffer.from('\n{"role":"user","content":"turn 1"}')]);
  const turn1Res = Buffer.from('{"reply":"answer 1"}');
  const turn2Req = Buffer.concat([sharedHistory, Buffer.from('\n{"role":"user","content":"turn 1"}\n{"role":"user","content":"turn 2"}')]);
  const turn2Res = Buffer.from('{"reply":"answer 2"}');

  const rec1 = wireStream('cap-1', 'trace-cdc-turn-1', 1, turn1Req, turn1Res);
  ingest(archive, rec1);
  const up = makeUploader(exporter);
  while (await up.runOnce()) { /* drain */ }

  const piecesAfterTurn1 = fake.pieces.size;
  expect(piecesAfterTurn1).toBeGreaterThan(5);
  expect([...fake.pieces.values()].every((p) => p.thread_id === CDC_PIECE_THREAD)).toBe(true);
  // Acknowledged chunks free their compressed bytes while keeping the hash index.
  expect(db.prepare('SELECT count(*) AS n FROM clickhouse_cdc_chunks WHERE sent=1 AND bytes IS NULL').get()).toEqual({ n: piecesAfterTurn1 });

  const rec2 = wireStream('cap-2', 'trace-cdc-turn-2', rec1.length + 1, turn2Req, turn2Res);
  ingest(archive, rec2);
  while (await up.runOnce()) { /* drain */ }

  const newPiecesForTurn2 = fake.pieces.size - piecesAfterTurn1;
  // Nearly all of sharedHistory was reused; only tail delta + new response were uploaded.
  expect(newPiecesForTurn2).toBeLessThanOrEqual(4);

  // Reconstruct both captures from ClickHouse pieces and verify exact SHA-256.
  for (const [traceId, expectedReq, expectedRes] of [
    ['trace-cdc-turn-1', turn1Req, turn1Res],
    ['trace-cdc-turn-2', turn2Req, turn2Res],
  ] as const) {
    const rows = [...fake.rows.values()].filter((r) => r.kind === 'capture-chunk' && r.trace_id === traceId);
    expect(rows.every((r) => r.schema_version === CLICKHOUSE_CDC_WIRE_VERSION)).toBe(true);
    for (const [dir, expected] of [['request', expectedReq], ['response', expectedRes]] as const) {
      const dirRows = rows.filter((r) => JSON.parse(r.record_json).direction === dir);
      const rebuilt = Buffer.concat(dirRows.flatMap((r) => r.request_pieces!.map((ref) => {
        const piece = fake.pieces.get(`${r.source_id}:${ref.piece_seq}`)!;
        expect(piece.thread_id).toBe(CDC_PIECE_THREAD);
        return Buffer.from(piece.bytes).subarray(ref.offset, ref.offset + ref.length);
      })));
      expect(rebuilt.equals(expected)).toBe(true);
    }
  }
});

it('coalesces 300 WebSocket frames (including empty frames) into 2 facts with exact frame boundaries', async () => {
  const { archive, exporter } = setup();
  const fake = await startDemoClickHouse();
  servers.push(fake);
  exporter.configure({ ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, includeBodies: true, endpoint: fake.endpoint });
  exporter.prepare();

  const req = Buffer.from('{"type":"ws.open"}');
  const res = randomBytes(300 * 128);
  const recs = wireStream('cap-ws', 'trace-cdc-ws-01', 1, req, res, { messages: 300, emptyFrame: true });
  ingest(archive, recs);
  const up = makeUploader(exporter);
  while (await up.runOnce()) { /* drain */ }

  const chunkFacts = [...fake.rows.values()].filter((r) => r.kind === 'capture-chunk' && r.trace_id === 'trace-cdc-ws-01');
  expect(chunkFacts).toHaveLength(2);
  const resFact = chunkFacts.find((r) => JSON.parse(r.record_json).direction === 'response')!;
  const meta = JSON.parse(resFact.record_json) as { representation: string; rawBytes: number; frames: CdcFrameBoundary[] };
  expect(meta.representation).toBe(CLICKHOUSE_CDC_WIRE);
  expect(meta.frames).toHaveLength(300);
  expect(meta.frames[1]!.length).toBe(0);
  expect(meta.frames.every((f) => f.end)).toBe(true);

  const rebuilt = Buffer.concat(resFact.request_pieces!.map((ref) => Buffer.from(fake.pieces.get(`${resFact.source_id}:${ref.piece_seq}`)!.bytes)));
  expect(rebuilt.length).toBe(meta.rawBytes);
  const end = [...fake.rows.values()].find((r) => r.kind === 'capture-end' && r.trace_id === 'trace-cdc-ws-01')!;
  expect(createHash('sha256').update(rebuilt).digest('hex')).toBe(JSON.parse(end.record_json).responseSha256);
});

it('clears the CDC chunk index on destination change and backfills all chunks fresh', async () => {
  const { db, archive, exporter } = setup();
  const first = await startDemoClickHouse();
  const second = await startDemoClickHouse();
  servers.push(first, second);

  exporter.configure({ ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, includeBodies: true, endpoint: first.endpoint });
  exporter.prepare();
  const req = randomBytes(32 * 1024), res = randomBytes(16 * 1024);
  ingest(archive, wireStream('cap-dest', 'trace-cdc-dest', 1, req, res));
  const up = makeUploader(exporter);
  while (await up.runOnce()) { /* drain */ }
  expect(first.pieces.size).toBeGreaterThan(0);

  exporter.configure({ ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, includeBodies: true, endpoint: second.endpoint });
  expect(db.prepare('SELECT count(*) AS n FROM clickhouse_cdc_chunks').get()).toEqual({ n: 0 });
  while (await up.runOnce()) { /* drain */ }
  expect(second.pieces.size).toBe(first.pieces.size);
  const reqFact = [...second.rows.values()].find((r) => r.kind === 'capture-chunk' && JSON.parse(r.record_json).direction === 'request')!;
  const rebuilt = Buffer.concat(reqFact.request_pieces!.map((ref) => Buffer.from(second.pieces.get(`${reqFact.source_id}:${ref.piece_seq}`)!.bytes)));
  expect(rebuilt.equals(req)).toBe(true);
});

it('emits partial CDC chunks when an open v5 capture is orphaned by a proxy epoch reset', async () => {
  const { archive, exporter } = setup();
  const fake = await startDemoClickHouse();
  servers.push(fake);
  exporter.configure({ ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, includeBodies: true, endpoint: fake.endpoint });
  exporter.prepare();

  const req = Buffer.from('partial-request-bytes-before-crash');
  const recs = wireStream('cap-orphan', 'trace-cdc-orphan', 1, req, Buffer.from('never-sent'));
  ingest(archive, recs.slice(0, 2)); // start + request data only, no end
  archive.ingest({ version: 2, epoch: 'next-epoch', dropped: 0, records: [] });

  const up = makeUploader(exporter);
  while (await up.runOnce()) { /* drain */ }
  const chunkFacts = [...fake.rows.values()].filter((r) => r.kind === 'capture-chunk' && r.trace_id === 'trace-cdc-orphan');
  expect(chunkFacts).toHaveLength(1);
  const rebuilt = Buffer.concat(chunkFacts[0]!.request_pieces!.map((ref) => Buffer.from(fake.pieces.get(`${chunkFacts[0]!.source_id}:${ref.piece_seq}`)!.bytes)));
  expect(rebuilt.equals(req)).toBe(true);
});

it('splits a large v5 capture across pieces-only and fact batches within CLICKHOUSE_BATCH_BYTES', () => {
  const { archive, exporter } = setup();
  exporter.configure({ ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, includeBodies: true, endpoint: 'http://127.0.0.1:8123' });
  exporter.prepare();
  const huge = randomBytes(CLICKHOUSE_BATCH_BYTES + CAPTURE_CHUNK_BYTES);
  ingest(archive, wireStream('cap-huge', 'trace-cdc-huge', 1, huge, Buffer.from('ok')));
  let batches = 0;
  for (;;) {
    const batch = exporter.prepare();
    if (!batch) break;
    expect(batch.pieces).toBe('');
    expect(Buffer.byteLength(batch.facts) + (batch.rawPieces?.byteLength ?? 0)).toBeLessThanOrEqual(CLICKHOUSE_BATCH_BYTES);
    exporter.acknowledge(batch.token, batch.destination);
    batches++;
  }
  expect(batches).toBeGreaterThan(1);
  expect(exporter.status()).toMatchObject({ queued: 0, discarded: 0 });
});

it('preserves CDC chunks queued before first prepare() on upgrade (S1) and reclaims unsent chunks when includeBodies turns off (S2/S3)', async () => {
  const { db, archive, exporter } = setup();
  const fake = await startDemoClickHouse();
  servers.push(fake);
  // Simulate upgrade: destination already configured in DB, no CDC_DELIVERY_DESTINATION meta yet.
  const cfg = { ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, includeBodies: true, endpoint: fake.endpoint };
  db.prepare('UPDATE clickhouse_export SET config=?').run(JSON.stringify(cfg));
  db.prepare("DELETE FROM archive_meta WHERE key='clickhouseCdcDeliveryDestination'").run();

  const req = randomBytes(24 * 1024), res = Buffer.from('upgrade-ok');
  const upgRecs = wireStream('cap-upg', 'trace-cdc-upg', 1, req, res);
  ingest(archive, upgRecs);
  const up = makeUploader(exporter);
  while (await up.runOnce()) { /* drain */ }
  expect(exporter.status()).toMatchObject({ queued: 0, error: null });
  const reqFact = [...fake.rows.values()].find((r) => r.kind === 'capture-chunk' && r.trace_id === 'trace-cdc-upg' && JSON.parse(r.record_json).direction === 'request')!;
  expect(Buffer.concat(reqFact.request_pieces!.map((ref) => Buffer.from(fake.pieces.get(`${reqFact.source_id}:${ref.piece_seq}`)!.bytes))).equals(req)).toBe(true);

  // Queue another capture with includeBodies on, then disable includeBodies before draining.
  ingest(archive, wireStream('cap-meta', 'trace-cdc-meta', upgRecs.length + 1, randomBytes(24 * 1024), Buffer.from('meta-res')));
  expect((db.prepare('SELECT count(*) AS n FROM clickhouse_cdc_chunks WHERE sent=0').get() as { n: number }).n).toBeGreaterThan(0);
  exporter.configure({ ...cfg, includeBodies: false });
  while (await up.runOnce()) { /* drain */ }
  // S2: unsent compressed chunks are reclaimed once no queued outbox row references content.
  expect(db.prepare('SELECT count(*) AS n FROM clickhouse_cdc_chunks WHERE sent=0').get()).toEqual({ n: 0 });
  // S3: metadata-only v5 capture-chunk facts still carry schema_version = 5.
  const metaChunks = [...fake.rows.values()].filter((r) => r.kind === 'capture-chunk' && r.trace_id === 'trace-cdc-meta');
  expect(metaChunks.length).toBeGreaterThan(0);
  expect(metaChunks.every((r) => r.schema_version === CLICKHOUSE_CDC_WIRE_VERSION && r.content_policy === 'metadata-only')).toBe(true);
});

it('achieves ~8 KiB average chunk size with normalized FastCDC (S4) and bounds frames in metadata-only mode (S6)', () => {
  const sample = randomBytes(4 * 1024 * 1024);
  const chunks = chunkBytes(sample);
  const avg = sample.length / chunks.length;
  expect(avg).toBeGreaterThan(6_500);
  expect(avg).toBeLessThan(9_500);

  const { archive, exporter } = setup();
  exporter.configure({ ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, includeBodies: false, endpoint: 'http://127.0.0.1:8123' });
  exporter.prepare();
  const records = wireStream('cap-ws-meta', 'trace-cdc-ws-meta', 1, Buffer.from('hi'), randomBytes(2_500 * 4), { messages: 2_500 });
  archive.ingestBatch([...capturePages(records)]);
  const facts: { kind: string; schema_version: number; record_json: string }[] = [];
  for (;;) {
    const batch = exporter.prepare();
    if (!batch) break;
    for (const line of batch.facts.trim().split('\n').filter(Boolean)) facts.push(JSON.parse(line));
    exporter.acknowledge(batch.token, batch.destination);
  }
  const resChunks = facts.filter((r) => r.kind === 'capture-chunk' && JSON.parse(r.record_json).direction === 'response');
  expect(resChunks.length).toBeGreaterThan(1);
  expect(resChunks.every((r) => r.schema_version === CLICKHOUSE_CDC_WIRE_VERSION && JSON.parse(r.record_json).frames.length <= 2_048)).toBe(true);
});

it('reconciles CDC binding before backfill after an older-build destination change (S7) and skips wire reads when trace export is off (S9)', () => {
  const { db, archive, exporter } = setup();
  // S9: when trace export is off, finalization creates zero CDC chunks and queues nothing.
  const req = randomBytes(24 * 1024), res = Buffer.from('s7-res');
  ingest(archive, wireStream('cap-s7', 'trace-cdc-s7', 1, req, res));
  expect(db.prepare('SELECT count(*) AS n FROM clickhouse_cdc_chunks').get()).toEqual({ n: 0 });
  expect(exporter.status().queued).toBe(0);

  const first = { ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, includeBodies: true, endpoint: 'http://127.0.0.1:8123' };
  exporter.configure(first);
  for (;;) { const b = exporter.prepare(); if (!b) break; exporter.acknowledge(b.token, b.destination); }
  expect((db.prepare('SELECT count(*) AS n FROM clickhouse_cdc_chunks WHERE sent=1').get() as { n: number }).n).toBeGreaterThan(0);

  // S7: simulate an older build changing destination (resets legacy sent, sets backfill_cursor, leaves clickhouse_cdc_chunks stale).
  const second = { ...first, endpoint: 'http://127.0.0.1:8124' };
  db.exec('DELETE FROM clickhouse_outbox; UPDATE archive_pieces SET sent=0');
  db.prepare('UPDATE clickhouse_export SET config=?, backfill_cursor=?').run(JSON.stringify(second), JSON.stringify(['', '']));
  const b1 = exporter.prepare()!;
  expect(b1.rawPieces?.byteLength).toBeGreaterThan(0);
  exporter.acknowledge(b1.token, b1.destination);
  while (true) { const b = exporter.prepare(); if (!b) break; exporter.acknowledge(b.token, b.destination); }
  expect(exporter.status()).toMatchObject({ queued: 0, error: null });
});
