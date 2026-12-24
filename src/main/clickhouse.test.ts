import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CAPTURE_BODY_LIMIT, DEFAULT_ARCHIVE_POLICY } from '@shared/archive';
import { CLICKHOUSE_BATCH_BYTES, CLICKHOUSE_BATCH_ROWS, CLICKHOUSE_OUTBOX_BYTES, CLICKHOUSE_SOURCE_LABEL_MAX, DEFAULT_CLICKHOUSE_CONFIG, validateClickHouseConfig, validateClickHouseCredentials } from '@shared/clickhouse';
import { openActivityDb } from './activityDb';
import { ArchiveStore } from './archiveStore';
import { CLICKHOUSE_SCHEMA, ClickHouseStore, defaultClickHouseConfig, defaultClickHouseSourceLabel, installClickHouseSchema } from './clickhouseStore';
import { encodeClickHouseLine, type OutboxRow } from './clickhouseLine';
import { ActivityLog } from './activityStore';
import { parseActivityEvent } from './sse';
import { dbs, setup, record, observe, ingest, config, lines, fact, enable } from './clickhouse.fixture';

it('validates config and source labels including stored v1-shaped configs', () => {
  expect(validateClickHouseConfig(DEFAULT_CLICKHOUSE_CONFIG)).toEqual(DEFAULT_CLICKHOUSE_CONFIG);
  const { sourceLabel: _, ...old } = config; expect(validateClickHouseConfig(old).sourceLabel).toBe('');
  expect(validateClickHouseConfig({ ...config, sourceLabel: ' desktop ' }).sourceLabel).toBe('desktop');
  for (const sourceLabel of ['x'.repeat(65), 'x\ny', '\u0085']) expect(() => validateClickHouseConfig({ ...config, sourceLabel })).toThrow(/label/);
  for (const endpoint of ['file:///tmp/x', 'http://user:secret@host', 'http://host/path']) expect(() => validateClickHouseConfig({ ...config, endpoint })).toThrow(/HTTP\(S\) origin/);
  expect(() => validateClickHouseCredentials({ username: 'x\nsecret', password: 'password' })).toThrow();
});
it('emits immutable facts transactionally, only while enabled and once per accepted input', () => {
  const { db, archive, store } = setup(); observe(archive); expect(store.status().queued).toBe(0);
  archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); enable(store); store.clear();
  const event = parseActivityEvent('{"request_id":"transaction","trace_id":"transaction-trace"}')!;
  expect(() => db.transaction(() => { archive.observe(event); ingest(archive); throw new Error('rollback'); })()).toThrow();
  expect(store.status().queued).toBe(0); expect(archive.detail('transaction-trace')).toBeNull();
  archive.observe(event); archive.observe(event); ingest(archive); ingest(archive);
  expect(lines(store.prepare()!.facts).map((r) => r.kind)).toEqual(['attempt', 'capture']);
  store.configure({ ...config, enabled: false }); observe(archive, 'disabled-trace'); ingest(archive, record(2)); expect(store.status().queued).toBe(2);
});
it('keeps outbox facts when archive retention and the 20,000 metadata cap prune identities', () => {
  const { db, archive, store } = setup(); enable(store); observe(archive);
  db.transaction(() => { for (let n = 0; n < 20_001; n++) db.prepare("INSERT INTO archive_entries(id,trace_id,at,state,reason) VALUES(?,?,?,'missing','')").run(`trace:bulk-${n}`, `bulk-${n}`, new Date(Date.now() + n + 1).toISOString()); })();
  archive.prune(Date.now(), true); expect(archive.detail('full-trace-0001')).toBeNull(); expect(store.status().queued).toBe(1);
  expect(lines(store.prepare()!.facts)[0].trace_id).toBe('full-trace-0001');
});
it('retains unacknowledged rows above the old outbox budget and rejects invalid metadata', () => {
  const { db, store } = setup(); enable(store); store.append(fact());
  db.prepare('UPDATE clickhouse_outbox SET bytes=?').run(CLICKHOUSE_OUTBOX_BYTES);
  db.prepare('UPDATE clickhouse_export SET queued_bytes=?').run(CLICKHOUSE_OUTBOX_BYTES);
  store.append(fact(1)); expect(store.status()).toMatchObject({ queued: 2, discarded: 0 });
  store.append({ ...fact(), record: { huge: 'x'.repeat(CLICKHOUSE_BATCH_BYTES) } }); store.append({ ...fact(), at: 'invalid' });
  expect(store.status()).toMatchObject({ queued: 2, discarded: 2, discardedBy: { oversized: 1, invalidTime: 1 } });
});
it('keeps discarded the sum of its reasons and attributes legacy counts once', () => {
  const { db, store } = setup();
  db.exec('DROP TRIGGER clickhouse_discards_total; DROP TABLE clickhouse_discards; UPDATE clickhouse_export SET discarded=10,oversized=3');
  db.exec(CLICKHOUSE_SCHEMA); db.exec(CLICKHOUSE_SCHEMA);
  expect(store.status()).toMatchObject({ discarded: 10, discardedBy: { unattributed: 7, oversized: 3, sourceGone: 0 } });
  enable(store); store.append({ ...fact(), at: 'invalid' });
  const { discarded, discardedBy } = store.status();
  expect(discardedBy.invalidTime).toBe(1); expect(discarded).toBe(Object.values(discardedBy).reduce((sum, n) => sum + n, 0));
  // A downgraded build adds to the total only; the remainder stays unattributed.
  db.exec('UPDATE clickhouse_export SET discarded=discarded+5'); expect(store.status().discardedBy.unattributed).toBe(12);
});
it('retries identical bytes, preserves new rows during upload, and binds acknowledgments to destination', () => {
  const { store } = setup(); enable(store); store.append(fact()); const b = store.prepare()!;
  store.fail(b.token, Date.now(), 'offline'); expect(store.prepare()).toBeNull(); store.retry(); expect(store.prepare()!.facts).toBe(b.facts);
  store.append(fact(1)); store.acknowledge(b.token, 'wrong'); expect(store.status().queued).toBe(2);
  store.acknowledge(b.token, b.destination); expect(store.status()).toMatchObject({ queued: 1, acknowledged: 1, attempts: 0 });
  // A new destination discards the old queue instead of refusing; an old-destination acknowledgment no longer applies.
  const late = store.prepare()!; store.configure({ ...config, tablePrefix: 'other' }); expect(store.status()).toMatchObject({ queued: 0, discarded: 1, discardedBy: { destination: 1 } });
  store.acknowledge(late.token, late.destination); expect(store.status().acknowledged).toBe(1);
});
it('applies current label and content policy at prepare time without changing stored content', () => {
  const { archive, store, db } = setup(); archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); enable(store); ingest(archive);
  expect(lines(store.prepare()!.facts)[0].content_policy).toBe('metadata-only');
  store.configure({ ...config, includeBodies: true, sourceLabel: 'desk' }); store.clear(); ingest(archive, record(2));
  let line = lines(store.prepare()!.facts)[0]; expect(line).toMatchObject({ content_policy: 'included', source_label: 'desk', schema_version: 2 });
  expect(line.at).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);
  archive.setPolicy(DEFAULT_ARCHIVE_POLICY); expect(lines(store.prepare()!.facts)[0].content_policy).toBe('included');
  expect((db.prepare('SELECT content FROM clickhouse_outbox LIMIT 1').get() as { content: string }).content).not.toContain('private-content');
  archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); store.clear();
  ingest(archive, record(3, { response: '\\'.repeat(1_000_000) }));
  expect(lines(store.prepare()!.facts)[0].content_policy).toBe('included');
  store.clear(); store.append(fact()); expect(lines(store.prepare()!.facts)[0].content_policy).toBe('source-unavailable');
});
/** An empty durable page: the journal backlog is drained. */
const caughtUp = (archive: ArchiveStore) => archive.ingest({ version: 2, epoch: 'epoch-a', dropped: 0, records: [] });
it.each(['disabled', 'restart', 'timeout'])('emits finalized facts on %s settlement', (mode) => {
  const { archive, store } = setup(); archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); enable(store); observe(archive); store.clear();
  if (mode === 'disabled') archive.setPolicy(DEFAULT_ARCHIVE_POLICY);
  if (mode === 'restart') { ingest(archive, record(1, { traceId: 'other-trace' })); ingest(archive, record(1, { epoch: 'epoch-b', traceId: 'third-trace' })); }
  if (mode === 'timeout') { caughtUp(archive); archive.prune(Date.now() + 11 * 60_000, true); }
  const finals = lines(store.prepare()!.facts).filter((r) => r.kind === 'finalized'); expect(finals).toHaveLength(1); expect(finals[0].trace_id).toBe('full-trace-0001');
});
it('keeps observed requests pending across a reopen until the durable journal is caught up', () => {
  const { db, archive, store } = setup(); archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); enable(store); observe(archive); store.clear();
  const reopened = new ArchiveStore(db, store);
  reopened.prune(Date.now() + 11 * 60_000, true);
  expect(store.prepare()).toBeNull(); expect(reopened.captureMetadata('full-trace-0001')?.state).toBe('pending');
  caughtUp(reopened); reopened.prune(Date.now() + 11 * 60_000, true);
  const finals = lines(store.prepare()!.facts).filter((r) => r.kind === 'finalized'); expect(finals).toHaveLength(1); expect(finals[0].trace_id).toBe('full-trace-0001');
});
it('pages backfill within a batch budget and pauses at the outbox budget', () => {
  const { archive, store, db } = setup();
  for (let n = 0; n < 3; n++) observe(archive, `backfill-trace-${n}`);
  db.prepare('UPDATE archive_entries SET model=?').run('x'.repeat(3 * 1024 * 1024));
  store.configure(config); const first = store.prepare()!; expect(first.rows).toBe(2); expect(store.status().backfilling).toBe(true);
  db.prepare('UPDATE clickhouse_outbox SET bytes=? WHERE seq=(SELECT min(seq) FROM clickhouse_outbox)').run(CLICKHOUSE_OUTBOX_BYTES);
  db.exec('UPDATE clickhouse_export SET queued_bytes=(SELECT sum(bytes) FROM clickhouse_outbox)');
  const queued = store.status().queued; store.prepare(); expect(store.status().queued).toBe(queued);
  store.acknowledge(first.token, first.destination); expect(store.prepare()!.rows).toBe(1); expect(store.status().backfilling).toBe(false);
});
it('clears outbox on archive clear and Activity clear', () => {
  const { archive, store, dir } = setup(); enable(store); observe(archive); archive.clear(); expect(store.status()).toMatchObject({ queued: 0, discarded: 1, discardedBy: { dataCleared: 1 }, backfilling: false });
  const log = new ActivityLog({ activityDb: path.join(dir, 'other.db'), legacyActivityDir: path.join(dir, 'legacy'), databaseKey: 'ab'.repeat(32), retentionDays: 7 });
  try { log.clickhouseConfigure(config); log.clickhousePrepare(); log.archiveObserve(parseActivityEvent('{"request_id":"clear","trace_id":"clear-trace"}')!); log.clear(); expect(log.clickhouseStatus()).toMatchObject({ queued: 0, discarded: 1, discardedBy: { dataCleared: 1 } }); } finally { log.close(); }
});
it('maintains queue totals through every removal path and caps backfill snapshots per step', () => {
  const { db, archive, store } = setup(); enable(store);
  const check = () => {
    const actual = db.prepare('SELECT count(*) AS queued,coalesce(sum(bytes),0) AS queuedBytes FROM clickhouse_outbox').get();
    expect(store.status()).toMatchObject(actual as { queued: number; queuedBytes: number });
  };
  store.append(fact()); check();
  const batch = store.prepare()!; store.acknowledge(batch.token, batch.destination); check();
  db.prepare("INSERT INTO clickhouse_outbox(kind,trace_id,at,capture_state,record,content,bytes) VALUES('attempt','budget',?,'','{}',NULL,?)").run(fact().at, CLICKHOUSE_OUTBOX_BYTES);
  check(); store.append(fact(1)); check(); expect(store.status()).toMatchObject({ queued: 2, discarded: 0 });
  store.clear(); check(); expect(store.status().discardedBy.queueCleared).toBe(2);
  const large = { ...fact(), record: { huge: '' } };
  const overhead = Buffer.byteLength(encodeClickHouseLine({ seq: Number.MAX_SAFE_INTEGER, kind: large.kind, trace_id: large.traceId, at: large.at, capture_state: large.captureState, record: JSON.stringify(large.record), content: null }, config, '0'.repeat(32), false));
  large.record.huge = 'x'.repeat(CLICKHOUSE_BATCH_BYTES - overhead);
  store.append(large); check(); store.configure({ ...config, sourceLabel: 'x'.repeat(CLICKHOUSE_SOURCE_LABEL_MAX) });
  const oversizedBatch = store.prepare()!; expect(oversizedBatch.rows).toBe(1); store.acknowledge(oversizedBatch.token, oversizedBatch.destination); check(); expect(store.status().discardedBy.oversized).toBe(0);
  store.append(fact()); archive.clear(); check(); expect(store.status().queuedBytes).toBe(0);
  store.configure({ ...config, enabled: false });
  db.transaction(() => { for (let n = 0; n <= CLICKHOUSE_BATCH_ROWS; n++) observe(archive, `bounded-${n}`); })();
  store.configure(config); expect(store.prepare()!.rows).toBe(CLICKHOUSE_BATCH_ROWS); check();
  expect(store.status()).toMatchObject({ queued: CLICKHOUSE_BATCH_ROWS, backfilling: true });
  store.prepare(); check(); expect(store.status().queued).toBe(CLICKHOUSE_BATCH_ROWS + 1);
});
it('streams only metadata when content export is disabled and stops at the byte boundary', () => {
  const includeBodies = false, captureBodies = true;
  const { db, archive, store } = setup();
  archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies }); store.configure({ ...config, includeBodies }); store.prepare();
  for (let n = 0; n < 3; n++) store.append({ ...fact(n), record: { padding: 'x'.repeat(CLICKHOUSE_BATCH_BYTES / 2) }, content: { request: 'x'.repeat(CLICKHOUSE_BATCH_BYTES) } });
  const prepare = db.prepare.bind(db); let read = 0, selected = '';
  vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    const statement = prepare(sql);
    if (sql.includes('FROM clickhouse_outbox ORDER BY seq LIMIT ?')) {
      selected = sql;
      const iterate = statement.iterate.bind(statement);
      vi.spyOn(statement, 'iterate').mockImplementation(function* (...args: unknown[]) {
        for (const row of iterate(...args) as IterableIterator<OutboxRow>) { read++; expect(row.content).toBeNull(); yield row; }
      });
    }
    return statement;
  });
  const batch = store.prepare()!;
  expect(selected).toContain('NULL AS content'); expect(read).toBe(2); expect(batch.rows).toBe(1);
  expect(lines(batch.facts)[0].content_policy).toBe(includeBodies ? 'source-unavailable' : 'metadata-only');
  expect(Buffer.byteLength(batch.facts)).toBeLessThanOrEqual(CLICKHOUSE_BATCH_BYTES);
});
it('drops all v1 tables and triggers on open and preserves v2 rows', () => {
  const { db, store, file } = setup(); enable(store); store.append(fact());
  db.exec('CREATE TABLE clickhouse_state(n); CREATE TABLE clickhouse_queue(n); CREATE TABLE clickhouse_batch(n); CREATE TRIGGER clickhouse_old AFTER INSERT ON archive_entries BEGIN SELECT 1; END;'); db.close();
  const reopened = openActivityDb(file, 'ab'.repeat(32)); dbs.push(reopened);
  expect(reopened.prepare("SELECT name FROM sqlite_master WHERE name IN ('clickhouse_state','clickhouse_queue','clickhouse_batch','clickhouse_old')").all()).toEqual([]);
  expect(new ClickHouseStore(reopened, new ArchiveStore(reopened)).status().queued).toBe(1);
});

it('limits batches to 1000 rows and uses equal jitter state backoff', () => {
  const { store, db } = setup(); enable(store); db.transaction(() => { for (let n = 0; n <= CLICKHOUSE_BATCH_ROWS; n++) store.append(fact(n)); })();
  const batch = store.prepare()!; expect(batch.rows).toBe(CLICKHOUSE_BATCH_ROWS);
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  for (let n = 0; n < 12; n++) { store.fail(batch.token, 1000, 'offline'); expect(store.status().nextAttemptAt).toBe(1000 + Math.min(300_000, 1000 * 2 ** Math.min(n, 9)) * 0.75); }
});
it('backfills retained content when enabled and when content export turns on', () => {
  const { archive, store } = setup(); archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); ingest(archive);
  store.configure(config); const metadata = store.prepare()!; expect(lines(metadata.facts)[0].kind).toBe('snapshot'); expect(metadata.facts).not.toContain('private-content'); store.acknowledge(metadata.token, metadata.destination);
  store.configure({ ...config, includeBodies: true }); expect(store.status().backfilling).toBe(true);
  const content = store.prepare()!; expect(content.pieces).toContain('private-content'); store.acknowledge(content.token, content.destination);
  archive.prune(Date.now() + 8 * 86_400_000, true); expect(store.status().queued).toBe(0);
});
it('backfills legacy snapshots without reading body pieces', () => {
  const { archive, store, db } = setup(); archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); observe(archive); ingest(archive);
  // Unreadable pieces: a body read would throw.
  db.exec("UPDATE archive_pieces SET bytes = x'00'");
  store.configure(config);
  expect(lines(store.prepare()!.facts)[0]).toMatchObject({ kind: 'snapshot', trace_id: 'full-trace-0001' });
});
it('retains queued content during an outage until delivery is acknowledged', () => {
  const { archive, store } = setup(); archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); store.configure({ ...config, includeBodies: true }); store.prepare(); ingest(archive);
  store.prepare(); archive.prune(Date.now() + 8 * 86_400_000, true);
  expect(archive.detail('full-trace-0001')!.state).toBe('complete'); const batch = store.prepare()!; expect(lines(batch.facts)[0].content_policy).toBe('included'); expect(store.status().contentExpired).toBe(0); store.acknowledge(batch.token, batch.destination); archive.prune(Date.now() + 8 * 86_400_000, true); expect(archive.detail('full-trace-0001')!.state).toBe('expired');
});

it('retains unacknowledged facts and pieces above the former outbox budget', () => {
  const { store, archive, db } = setup(); archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  store.configure({ ...config, includeBodies: true }); store.prepare(); ingest(archive);
  const first = store.prepare()!;
  db.prepare('UPDATE clickhouse_outbox SET bytes=?').run(CLICKHOUSE_OUTBOX_BYTES);
  db.prepare('UPDATE clickhouse_export SET queued_bytes=?').run(CLICKHOUSE_OUTBOX_BYTES);
  ingest(archive, record(2));
  expect(store.status()).toMatchObject({ discarded: 0, queued: 2 });
  expect(store.prepare()!.pieces).toBe(first.pieces);
});
it('includes escaped content above the normal batch limit', () => {
  const { store, archive, db } = setup(); archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  store.configure({ ...config, includeBodies: true }); store.prepare();
  ingest(archive, record(1, { request: '\\'.repeat(1_000_000), response: '\\'.repeat(1_000_000), frames: Array.from({ length: 8 }, (_, i) => ({ index: i, at: new Date().toISOString(), direction: 'response', type: 'text', truncated: false, payload: '\\'.repeat(190_000) })) }));
  const batch = store.prepare()!; expect(batch.pieces.length).toBeGreaterThan(0);
  store.acknowledge(batch.token, batch.destination); const terminal = batch.facts ? batch : store.prepare()!; expect(lines(terminal.facts)[0].content_policy).toBe('included'); store.acknowledge(terminal.token, terminal.destination);
  expect((db.prepare('SELECT count(*) AS n FROM archive_pieces WHERE sent=1').get() as { n: number }).n).toBeGreaterThan(0);
});
it('resets local v2 exporter state once and leaves the archive intact', () => {
  const { db, store, file, archive } = setup(); enable(store); store.append(fact());
  archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }); ingest(archive);
  const source = db.prepare('SELECT source_id FROM clickhouse_export').get();
  db.exec("DELETE FROM archive_meta WHERE key='clickhouseV1'"); db.close();
  const reopened = openActivityDb(file, 'ab'.repeat(32)); dbs.push(reopened);
  const restored = new ArchiveStore(reopened), exporter = new ClickHouseStore(reopened, restored);
  expect(exporter.status().queued).toBe(0); expect(exporter.config()).toEqual(defaultClickHouseConfig());
  expect(reopened.prepare('SELECT source_id FROM clickhouse_export').get()).not.toEqual(source);
  expect(restored.detail('full-trace-0001')?.request).toBe(record().request);
});

it.each(['pieces', 'thread'] as const)('blocks delivery explicitly when queued %s is unavailable', (missing) => {
  const { store, archive, db } = setup(); archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  store.configure({ ...config, includeBodies: true }); store.prepare(); ingest(archive);
  db.exec(missing === 'pieces' ? 'DELETE FROM archive_pieces' : 'DELETE FROM archive_threads'); store.append(fact());
  expect(() => store.prepare()).toThrow(/unavailable/); expect(store.status()).toMatchObject({ queued: 2, discarded: 0, contentExpired: 0 });
});

it('delivers large legacy pieces before their referencing fact across batches', () => {
  const { archive, store } = setup(); archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  store.configure({ ...config, includeBodies: true }); store.prepare();
  const request = 'x'.repeat(CAPTURE_BODY_LIMIT);
  ingest(archive, record(1, { request }));
  const batch = store.prepare()!;
  expect(Buffer.byteLength(batch.pieces)).toBeGreaterThan(CLICKHOUSE_BATCH_BYTES);
  expect(batch.facts).toBe(''); store.acknowledge(batch.token, batch.destination); const terminal = store.prepare()!;
  const capture = lines(terminal.facts).find((f) => f.kind === 'capture');
  expect(capture.content_policy).toBe('included');
  const pieces = new Map(lines(batch.pieces).map((p) => [String(p.seq), p.bytes]));
  expect(capture.request_pieces.map(({ piece_seq: id, offset, length }: { piece_seq: number | string; offset: number; length: number }) => pieces.get(String(id)).slice(offset, offset + length)).join('')).toBe(request);
  store.acknowledge(terminal.token, terminal.destination); expect(store.status().queued).toBe(0);
});

it('exports dictionary-compressed request pieces as plain text bytes', () => {
  const { db, archive, store } = setup();
  archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  store.configure({ ...config, includeBodies: true }); store.prepare();
  ingest(archive, record(1, { request: 'prefix first suffix' }));
  const first = store.prepare()!; store.acknowledge(first.token, first.destination);
  ingest(archive, record(2, { request: 'prefix second suffix' }));
  const piece = db.prepare('SELECT id,dict FROM archive_pieces WHERE dict IS NOT NULL').get() as { id: number; dict: string };
  expect(JSON.parse(piece.dict).length).toBeGreaterThan(0);
  expect(lines(store.prepare()!.pieces)).toContainEqual(expect.objectContaining({ seq: piece.id, bytes: 'second' }));
});

it('keeps the source label across a reopen', () => {
  const { db, store, file } = setup();
  store.configure({ ...config, sourceLabel: 'desktop-dev' }); db.close();
  const reopened = openActivityDb(file, 'ab'.repeat(32)); dbs.push(reopened);
  let again: ClickHouseStore;
  const archive = new ArchiveStore(reopened, { append: (f) => again.append(f) }); again = new ClickHouseStore(reopened, archive);
  expect(again.config().sourceLabel).toBe('desktop-dev');
});

it('defaults database to spillway and source label to spillway-<machine> without overwriting configured installs', () => {
  expect(DEFAULT_CLICKHOUSE_CONFIG.database).toBe('spillway');
  expect(defaultClickHouseSourceLabel('Workstation.local')).toBe('spillway-Workstation');
  expect(defaultClickHouseSourceLabel("Shawn's-Mac.local")).toBe("spillway-Shawn's-Mac");
  expect(defaultClickHouseSourceLabel('')).toBe('');
  expect(defaultClickHouseSourceLabel('a'.repeat(80)).length).toBe(CLICKHOUSE_SOURCE_LABEL_MAX);

  const { db, store } = setup();
  expect(store.config()).toEqual(defaultClickHouseConfig());

  // Legacy unconfigured row migrates once to spillway + machine label.
  db.prepare("DELETE FROM archive_meta WHERE key='clickhouseDefaults'").run();
  db.prepare('UPDATE clickhouse_export SET config=? WHERE singleton=1').run(JSON.stringify({ ...DEFAULT_CLICKHOUSE_CONFIG, database: 'default', sourceLabel: '' }));
  installClickHouseSchema(db, 'Studio-Mac.local');
  expect(store.config()).toMatchObject({ database: 'spillway', sourceLabel: 'spillway-Studio-Mac' });

  // A configured install keeps its saved database and source label.
  db.prepare("DELETE FROM archive_meta WHERE key='clickhouseDefaults'").run();
  store.configure({ ...DEFAULT_CLICKHOUSE_CONFIG, endpoint: 'http://127.0.0.1:8123', database: 'default', sourceLabel: '' });
  installClickHouseSchema(db, 'Studio-Mac.local');
  expect(store.config()).toMatchObject({ database: 'default', sourceLabel: '' });
});
it('saves the config while the price worker is writing on its own connection', () => {
  const { db, store, file } = setup(); enable(store); store.append(fact());
  const other = openActivityDb(file, 'ab'.repeat(32)); dbs.push(other);
  other.pragma('busy_timeout = 0');
  const write = () => { try { other.prepare("INSERT OR REPLACE INTO meta VALUES ('other-writer', '1')").run(); } catch { /* Locked out until the save commits. */ } };
  const prepare = db.prepare.bind(db);
  // Lands right after the save's first read of its transaction and before its first write.
  vi.spyOn(db, 'prepare').mockImplementationOnce((sql: string) => { write(); return prepare(sql); });
  store.configure({ ...config, endpoint: 'http://127.0.0.1:8124' });
  expect(store.config().endpoint).toBe('http://127.0.0.1:8124');
});
