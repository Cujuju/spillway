import { expect, it, vi } from 'vitest';
import { DEFAULT_ARCHIVE_POLICY } from '@shared/archive';
import { CLICKHOUSE_BATCH_BYTES, CLICKHOUSE_BATCH_ROWS, CLICKHOUSE_TABLES_MISSING } from '@shared/clickhouse';
import { openActivityDb } from './activityDb';
import { ArchiveStore } from './archiveStore';
import { ClickHouseStore } from './clickhouseStore';
import { ClickHouseUploader } from './clickhouseUploader';
import { checkClickHouseSchema, CLICKHOUSE_DISK_FULL_CODE, CLICKHOUSE_DISK_FULL_ERROR, clickhouseRequest, clickhouseTimeout, insertClickHouse, sameClickHouseType } from './clickhouseHttp';
import { dbs, setup, record, ingest, config, lines, fact, server, uploader } from './clickhouse.fixture';

it('accepts unversioned plain/shared/replicated engines and validates exact schema keys', async () => {
  const s = await server(), c = { ...config, endpoint: s.endpoint }, signal = new AbortController().signal;
  for (const engine of ['ReplacingMergeTree', 'ReplacingMergeTree()', "SharedReplacingMergeTree('/path,comma','replica') ORDER BY (source_id, at, seq)", "ReplicatedReplacingMergeTree('/path','{replica}')"]) { s.behavior.engine = engine; await expect(checkClickHouseSchema(c, undefined, signal)).resolves.toBeUndefined(); }
  for (const engine of ['MergeTree()', 'ReplacingMergeTree(revision)', "SharedReplacingMergeTree('/path','replica',seq)"]) { s.behavior.engine = engine; await expect(checkClickHouseSchema(c, undefined, signal)).rejects.toThrow(/schema v2/); }
  s.behavior.engine = 'ReplacingMergeTree'; s.behavior.partition = ''; await expect(checkClickHouseSchema(c, undefined, signal)).rejects.toThrow();
  s.behavior.partition = 'toYYYYMM(at)'; s.behavior.sorting = 'source_id,seq'; await expect(checkClickHouseSchema(c, undefined, signal)).rejects.toThrow();
  s.behavior.sorting = 'source_id,at,seq'; s.behavior.schema = false; await expect(checkClickHouseSchema(c, undefined, signal)).rejects.toThrow();
});
it('keeps uncertain inserts, drains continuously, caches schema and checks full responses', async () => {
  const s = await server(), { store } = setup(); store.configure({ ...config, endpoint: s.endpoint }); store.prepare(); store.append(fact());
  const upload = uploader(store); s.behavior.insertStatus = 500;
  expect(await upload.runOnce()).toBe(false); expect(store.status()).toMatchObject({ queued: 1, attempts: 1 });
  s.behavior.insertStatus = 200; store.retry(); expect(await upload.runOnce()).toBe(true);
  const inserts = s.requests.filter((r) => r.sql.startsWith('INSERT')); expect(inserts[0]!.sql).toBe(inserts[1]!.sql); expect(s.rows.size).toBe(1);
  const checks = s.requests.length; store.append(fact(2)); expect(await upload.runOnce()).toBe(true); expect(s.requests.length).toBe(checks + 1);
  expect(inserts[0]!.sql).toContain('async_insert=1, wait_for_async_insert=1'); expect(inserts[0]!.url).toBe('/?wait_end_of_query=1');
  s.behavior.insertBody = 'secret'; await expect(insertClickHouse({ ...config, endpoint: s.endpoint }, undefined, '{}\n', new AbortController().signal)).rejects.toThrow(/unexpected/);
  s.behavior.status = 401; await expect(clickhouseRequest({ ...config, endpoint: s.endpoint }, undefined, 'SELECT 1', new AbortController().signal)).rejects.toThrow(/HTTP 401/);
  expect(clickhouseTimeout(CLICKHOUSE_BATCH_BYTES)).toBeGreaterThan(120_000);
});

it('keeps continuous drain and the rejected-run scheduling backstop', async () => {
  const s = await server(), { store, db } = setup(); store.configure({ ...config, endpoint: s.endpoint }); store.prepare();
  db.transaction(() => { for (let n = 0; n <= CLICKHOUSE_BATCH_ROWS; n++) store.append(fact(n)); })();
  const upload = uploader(store);
  try { upload.start(); await vi.waitFor(() => expect(store.status().acknowledged).toBe(CLICKHOUSE_BATCH_ROWS + 1), { timeout: 2000 }); } finally { await upload.stop(); }
  expect(s.requests.filter((r) => r.sql.startsWith('INSERT'))).toHaveLength(2);
  vi.spyOn(upload, 'runOnce').mockRejectedValueOnce(new Error('escaped'));
  try { upload.start(); await vi.waitFor(() => expect(upload.error).toBe('ClickHouse delivery failed unexpectedly')); } finally { await upload.stop(); }
});

it('sends pieces before facts, resends after queue clear, and acknowledges only delivered pieces', async () => {
  const s = await server(), { store, archive, db } = setup();
  archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  store.configure({ ...config, endpoint: s.endpoint, includeBodies: true }); store.prepare(); ingest(archive);
  const first = store.prepare()!; expect(lines(first.pieces)).toHaveLength(1);
  expect(first.facts).not.toContain('private-content');
  store.clear(); ingest(archive, record(2));
  expect(store.prepare()!.pieces).toBe(first.pieces);
  expect(await uploader(store).runOnce()).toBe(true);
  const inserts = s.requests.filter((r) => r.sql.startsWith('INSERT'));
  expect(inserts).toHaveLength(2); expect(inserts[0]!.sql).toContain('_pieces`'); expect(inserts[1]!.sql).toContain('_facts`');
  expect(s.pieces.size).toBe(1); expect(s.rows.size).toBe(1);
  expect(db.prepare('SELECT count(*) AS n FROM archive_pieces WHERE sent=1').get()).toEqual({ n: 1 });
  ingest(archive, record(3)); expect(store.prepare()!.pieces).toBe('');
  store.clear(); store.configure({ ...config, endpoint: s.endpoint, tablePrefix: 'changed', includeBodies: true });
  expect(store.prepare()!.pieces).toContain('private-content');
});

it('names the setup step for HTTP failures without echoing the body', async () => {
  for (const [status, hint] of [[403, 'grants'], [404, 'Create table'], [500, 'server or schema failure']] as const) {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('secret echo', { status }));
    const failure = clickhouseRequest(config, undefined, 'SELECT 1', new AbortController().signal);
    await expect(failure).rejects.toThrow(`ClickHouse HTTP ${status}`);
    await expect(failure).rejects.toThrow(hint);
    await expect(failure).rejects.not.toThrow('secret echo');
  }
});

it('matches pretty-printed ClickHouse types but not different ones', () => {
  const compact = 'Array(Tuple(piece_seq UInt64, offset UInt32, length UInt32))';
  expect(sameClickHouseType('Array(Tuple(\n    piece_seq UInt64,\n    offset UInt32,\n    length UInt32))', compact)).toBe(true);
  expect(sameClickHouseType('Array(Tuple(\n    piece_seq UInt64,\n    offset UInt64,\n    length UInt32))', compact)).toBe(false);
  expect(sameClickHouseType("DateTime64(3,'UTC')", "DateTime64(3, 'UTC')")).toBe(true);
});

it('reports missing tables so the page can offer Create tables', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('1\n')).mockResolvedValueOnce(new Response('', { status: 404 }));
  await expect(checkClickHouseSchema(config, undefined, new AbortController().signal)).rejects.toThrow(CLICKHOUSE_TABLES_MISSING);
});

it('pauses delivery losslessly across restarts, pins queued bodies, and resumes without backfill or duplicates', async () => {
  const s = await server();
  const { db, archive, store, file } = setup();
  const cfg = { ...config, endpoint: s.endpoint, includeBodies: true };
  archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  store.configure(cfg); store.prepare();
  ingest(archive, record(1, { traceId: 'trace-before-pause', request: 'before-pause-body' }));
  const uploader = new ClickHouseUploader({
    status: async () => store.status(), prepare: async () => store.prepare(),
    acknowledge: async (t, d) => store.acknowledge(t, d), fail: async (t, n, e) => store.fail(t, n, e),
  }, () => undefined);
  expect(await uploader.runOnce()).toBe(true);
  const sentBefore = (db.prepare('SELECT count(*) AS n FROM archive_pieces WHERE sent=1').get() as { n: number }).n;
  const rowsBefore = s.rows.size;
  expect(sentBefore).toBeGreaterThan(0);

  store.configure({ ...cfg, deliveryPaused: true });
  db.close();
  const reopened = openActivityDb(file, 'ab'.repeat(32)); dbs.push(reopened);
  let resumedStore!: ClickHouseStore;
  const resumedArchive = new ArchiveStore(reopened, { append: (f) => resumedStore.append(f) });
  resumedStore = new ClickHouseStore(reopened, resumedArchive);
  expect(resumedStore.config().deliveryPaused).toBe(true);

  const oldAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
  ingest(resumedArchive, record(2, { id: 'capture-two', traceId: 'trace-while-paused', startedAt: oldAt, request: 'while-paused-body' }));
  resumedArchive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true, retentionDays: 1 });
  resumedArchive.prune();
  expect(resumedArchive.detail('trace-while-paused')?.request).toBe('while-paused-body');
  expect(resumedStore.prepare()).toBeNull();
  const resumedUploader = new ClickHouseUploader({
    status: async () => resumedStore.status(), prepare: async () => resumedStore.prepare(),
    acknowledge: async (t, d) => resumedStore.acknowledge(t, d), fail: async (t, n, e) => resumedStore.fail(t, n, e),
  }, () => undefined);
  const insertsBefore = s.requests.filter((r) => r.sql.startsWith('INSERT')).length;
  expect(await resumedUploader.runOnce()).toBe(false);
  expect(s.requests.filter((r) => r.sql.startsWith('INSERT')).length).toBe(insertsBefore);
  const pausedStatus = resumedStore.status();
  expect(pausedStatus.queued).toBeGreaterThan(0);
  expect(pausedStatus.queuedBytes).toBeGreaterThan(0);
  expect(pausedStatus.backfilling).toBe(false);

  resumedStore.configure({ ...cfg, deliveryPaused: false });
  expect(resumedStore.status().backfilling).toBe(false);
  expect((reopened.prepare('SELECT count(*) AS n FROM archive_pieces WHERE sent=1').get() as { n: number }).n).toBe(sentBefore);
  expect(await resumedUploader.runOnce()).toBe(true);
  expect(resumedStore.status()).toMatchObject({ queued: 0, queuedBytes: 0, acknowledged: pausedStatus.acknowledged + pausedStatus.queued });
  expect(s.rows.size).toBe(rowsBefore + pausedStatus.queued);
  expect([...s.rows.values()].filter((r) => r.trace_id === 'trace-before-pause')).toHaveLength(rowsBefore);
});

it('auto-pauses delivery on ClickHouse NOT_ENOUGH_SPACE and resumes cleanly on retry', async () => {
  const s = await server();
  const { store } = setup();
  store.configure({ ...config, endpoint: s.endpoint }); store.prepare();
  store.append(fact(1));
  const uploader = new ClickHouseUploader({
    status: async () => store.status(), prepare: async () => store.prepare(),
    acknowledge: async (t, d) => store.acknowledge(t, d), fail: async (t, n, e) => store.fail(t, n, e),
  }, () => undefined);

  s.behavior.insertStatus = 500; s.behavior.insertExceptionCode = CLICKHOUSE_DISK_FULL_CODE; s.behavior.partialRows = 0;
  expect(await uploader.runOnce()).toBe(false);
  expect(store.status()).toMatchObject({ config: { deliveryPaused: true }, queued: 1, attempts: 0, nextAttemptAt: 0, error: CLICKHOUSE_DISK_FULL_ERROR });
  const insertsAfterPause = s.requests.filter((r) => r.sql.startsWith('INSERT')).length;
  expect(await uploader.runOnce()).toBe(false);
  expect(s.requests.filter((r) => r.sql.startsWith('INSERT')).length).toBe(insertsAfterPause);

  s.behavior.insertStatus = 200; s.behavior.insertExceptionCode = ''; s.behavior.partialRows = -1;
  store.retry();
  expect(store.status()).toMatchObject({ config: { deliveryPaused: false }, error: null });
  expect(await uploader.runOnce()).toBe(true);
  expect(store.status()).toMatchObject({ queued: 0, queuedBytes: 0, acknowledged: 1, error: null });
  expect(s.rows.size).toBe(1);
});
