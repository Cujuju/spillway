import { once } from 'node:events';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import type Database from 'better-sqlite3-multiple-ciphers';
import { expect, it } from 'vitest';
import type { EvalAnnotation, EvalCase } from '@shared/evalCase';
import { ACTIVITY_BUSY_TIMEOUT_MS } from './activityDb';
import { config, enable, observe, record, setup } from './clickhouse.fixture';
import { EvalCaseStore } from './evalCaseStore';

/** Long enough that a write made at once meets the lock. */
const HOLD_MS = 150;

/** Runs `write` while another connection holds the write lock, as background repricing does. */
async function whileLocked(db: Database.Database, write: () => void): Promise<void> {
  const worker = new Worker(`
    const { workerData: d, parentPort } = require('node:worker_threads');
    const Database = require(d.module);
    const db = new Database(d.file);
    db.pragma('busy_timeout = ' + d.timeout);
    db.pragma("cipher='chacha20'"); db.pragma('kdf_iter = ' + d.rounds); db.pragma("hexkey='" + d.key + "'");
    db.exec('BEGIN IMMEDIATE');
    parentPort.postMessage('locked');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, d.hold);
    db.exec('COMMIT');
    db.close();
  `, { eval: true, workerData: { module: createRequire(import.meta.url).resolve('better-sqlite3-multiple-ciphers'),
    file: db.name, rounds: Number(db.pragma('kdf_iter', { simple: true })), key: 'ab'.repeat(32), timeout: ACTIVITY_BUSY_TIMEOUT_MS, hold: HOLD_MS } });
  const exited = once(worker, 'exit');
  try {
    await once(worker, 'message');
    write();
  } finally { await exited; }
}

it('saves ClickHouse settings, delivers and clears the queue while another connection writes', async () => {
  const { db, store, archive } = setup();
  await whileLocked(db, () => store.configure(config));
  expect(store.config().enabled).toBe(true);
  observe(archive);
  let batch: ReturnType<typeof store.prepare> = null;
  await whileLocked(db, () => { batch = store.prepare(); });
  expect(batch).not.toBeNull();
  await whileLocked(db, () => store.acknowledge(batch!.token, batch!.destination));
  expect(store.status().queued).toBe(0);
  observe(archive, 'full-trace-0002');
  await whileLocked(db, () => store.clear());
  expect(store.status().queued).toBe(0);
});

it('stores captures and eval cases while another connection writes', async () => {
  const { db, store, archive } = setup();
  enable(store);
  archive.setPolicy({ ...archive.status().policy, captureBodies: true });
  const captured = record();
  const page = { version: 1 as const, epoch: captured.epoch, dropped: 0, records: [captured] };
  await whileLocked(db, () => archive.ingest(page));
  expect(archive.status().bodies).toBe(1);
  await whileLocked(db, () => archive.ingest({ version: 2, epoch: 'epoch-b', dropped: 0, records: [] }));
  expect(archive.status().epoch).toBe('epoch-b');
  const evals = new EvalCaseStore(db, archive);
  const annotation: EvalAnnotation = { title: 'Case', notes: '', expectedOutcome: '', assertions: [], context: { repository: '', revision: '', workspace: 'unknown', notes: '' } };
  let created!: EvalCase;
  await whileLocked(db, () => { created = evals.create('20000000-0000-4000-8000-000000000001', captured.traceId, annotation, true); });
  await whileLocked(db, () => evals.revise('20000000-0000-4000-8000-000000000002', created.id, created.revision, { ...annotation, title: 'Renamed' }));
  expect(evals.get(created.id).annotation.title).toBe('Renamed');
});
