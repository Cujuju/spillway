import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { archiveCursor, CAPTURE_BODY_LIMIT, DEFAULT_ARCHIVE_POLICY, type CaptureRecord } from '@shared/archive';
import { openActivityDb, type Db } from './activityDb';
import { ArchiveStore, MAX_METADATA } from './archiveStore';
import { parseActivityEvent } from './sse';
import { dbs, setup, record, observe } from './archiveStore.fixture';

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
  store.prune(Date.now() + 11 * 60_000, true);
  expect(store.detail('inbound-full-1')?.state).toBe('pending');
  store.ingest({ version: 2, epoch: 'epoch-a', dropped: 0, records: [] });
  store.prune(Date.now() + 11 * 60_000, true);
  expect(store.detail('inbound-full-1')?.state).toBe('missing');
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record()] }); store.clear();
  expect(store.query({ text: 'needle' }).entries).toEqual([]); expect(store.status().entries).toBe(0);
});
it('caps only body-less metadata, keeping bodies inside retention and budget, and records the trimmed horizon', () => {
  const { store, db } = setup(); store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  observe(store); store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record()] });
  const oldest = '2000-01-01T00:00:00.000Z', newer = new Date(Date.now() + 1000).toISOString();
  db.transaction(() => {
    const insert = db.prepare("INSERT INTO archive_entries(id,trace_id,at,state,reason) VALUES(?,?,?,'missing','metadata-only')");
    insert.run('trace:metadata-old', 'metadata-old', oldest);
    for (let i = 0; i < MAX_METADATA; i++) insert.run(`trace:metadata-${i}`, `metadata-${i}`, newer);
  })();
  expect(store.captureWindow().trimmedThrough).toBeNull();
  // Once a prune is due, the lookup itself trims the entry and advances the cutoff.
  vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ['Date'] });
  try { expect(store.captureMetadata('metadata-old')).toBeNull(); } finally { vi.useRealTimers(); }
  expect(store.captureWindow().trimmedThrough).toBe(newer);
  expect(store.detail('inbound-full-1')).toMatchObject({ state: 'complete', request: '{"input":"needle private prompt"}' });
  expect(store.detail('metadata-old')).toBeNull();
  expect(store.status().entries).toBe(MAX_METADATA);
  store.clear();
  expect(store.captureWindow().trimmedThrough).toBeNull();
});
it('reads capture polling state from archive metadata alone, matching status', () => {
  const { db, store } = setup();
  const fromStatus = () => { const s = store.status(); return { clearPending: s.clearPending ?? false, captureBodies: s.policy.captureBodies, epoch: s.epoch, sequence: s.sequence }; };
  expect(store.syncState()).toEqual(fromStatus());
  store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); observe(store);
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record()] });
  expect(store.syncState()).toEqual({ ...fromStatus(), captureBodies: true, epoch: 'epoch-a', sequence: 1 });
  store.clear();
  expect(store.syncState()).toEqual({ ...fromStatus(), clearPending: true });
  const prepare = vi.spyOn(db, 'prepare');
  store.syncState();
  expect(prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql !== 'SELECT value FROM archive_meta WHERE key = ?')).toEqual([]);
});
it('reads legacy snapshot metadata without reading body pieces', () => {
  const { db, store } = setup();
  store.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); observe(store);
  store.ingest({ version: 1, epoch: 'epoch-a', dropped: 0, records: [record()] });
  const { request: _request, response: _response, frames: _frames, ...expected } = store.detail('inbound-full-1')!;
  // Unreadable pieces: a body read would throw.
  db.exec("UPDATE archive_pieces SET bytes = x'00'");
  expect(() => store.detail('inbound-full-1')).toThrow();
  expect(JSON.stringify(store.legacyDetailMetadata('inbound-full-1'))).toBe(JSON.stringify(expected));
  expect(store.legacyDetailMetadata('unknown-id')).toBeNull();
});
