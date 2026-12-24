import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, expect, it, vi } from 'vitest';
import {
  COMPACTION_REQUEST_SUFFIX, COMPACTION_STAGING_SUFFIX, compactIfRequested,
  compactionRequiredFreeBytes, compactionState, databaseSpace, requestCompaction,
} from './activityCompaction';
import { openActivityDb, openKeyed, WAL_SIZE_LIMIT_BYTES, type Db } from './activityDb';
import { VACUUM_SLICE_PAGES } from './freelistVacuum';
import { FAST_KEY_PRAGMA } from './vitest.setup';

const KEY_BYTES = 32;
const INCREMENTAL = 2;
const FREED_ROWS = VACUUM_SLICE_PAGES * 4;
const LIVE_ROWS = VACUUM_SLICE_PAGES;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function checksum(db: Db): string {
  const hash = createHash('sha256');
  const rows = db.prepare('SELECT id, day, failed, event FROM requests ORDER BY id');
  for (const row of rows.iterate()) hash.update(JSON.stringify(row));
  return hash.digest('hex');
}

function fixture(liveRows = LIVE_ROWS) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "spillway's-compaction-"));
  dirs.push(dir);
  const file = path.join(dir, 'activity.db');
  const key = randomBytes(KEY_BYTES).toString('hex');
  const db = openActivityDb(file, key);
  try {
    const { pageSize } = databaseSpace(db);
    const insert = db.prepare(`INSERT INTO requests (day, failed, event)
      VALUES ('2026-01-01', 0, json_object('payload', hex(randomblob(?))))`);
    db.transaction(() => {
      for (let i = 0; i < FREED_ROWS + liveRows; i++) insert.run(pageSize);
      db.prepare('DELETE FROM requests WHERE id <= ?').run(FREED_ROWS);
    })();
    return {
      file, key, marker: file + COMPACTION_REQUEST_SUFFIX, staging: file + COMPACTION_STAGING_SUFFIX,
      space: databaseSpace(db), rows: checksum(db),
    };
  } finally { db.close(); }
}

it('maps the copy start and each outcome to a fresh compaction state', () => {
  const empty = { done: 0, total: 0, beforeBytes: 0, afterBytes: 0, message: null };
  const total = WAL_SIZE_LIMIT_BYTES;
  const sizes = { beforeBytes: total * 2, afterBytes: total };
  expect(compactionState({ state: 'compacting', total })).toEqual({ ...empty, state: 'compacting', total });
  expect(compactionState({ state: 'done', ...sizes })).toEqual({ ...empty, state: 'done', ...sizes });
  expect(compactionState({ state: 'skipped', reason: 'No space' })).toEqual({ ...empty, state: 'skipped', message: 'No space' });
  expect(compactionState({ state: 'failed', error: 'Copy failed' })).toEqual({ ...empty, state: 'failed', message: 'Copy failed' });
});

it('leaves the database untouched without a marker', () => {
  const { file, key } = fixture();
  const before = readFileSync(file);
  expect(compactIfRequested(file, key, { started: vi.fn() })).toBeNull();
  expect(readFileSync(file).equals(before)).toBe(true);
});

it('reclaims the freelist while preserving every request, encryption and incremental vacuum', () => {
  const { file, key, marker, staging, space, rows } = fixture();
  const beforeBytes = statSync(file).size;
  expect(space.freePages).toBeGreaterThan(VACUUM_SLICE_PAGES);
  requestCompaction(file);
  const started = vi.fn();
  const outcome = compactIfRequested(file, key, { started });
  const afterBytes = statSync(file).size;
  expect(outcome).toEqual({ state: 'done', beforeBytes, afterBytes });
  expect(afterBytes).toBeLessThan(beforeBytes);
  expect(started).toHaveBeenCalledExactlyOnceWith(beforeBytes - space.freePages * space.pageSize);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(staging)).toBe(false);

  const db = openKeyed(file, key);
  try {
    expect(databaseSpace(db).freePages).toBe(0);
    expect(checksum(db)).toBe(rows);
    expect(db.pragma('auto_vacuum', { simple: true })).toBe(INCREMENTAL);
  } finally { db.close(); }
  const keyless = new Database(file, { readonly: true });
  try {
    expect(() => keyless.prepare('SELECT count(*) FROM requests').get()).toThrow(expect.objectContaining({ code: 'SQLITE_NOTADB' }));
  } finally { keyless.close(); }
});

it('consumes a short-disk request once and leaves the source bytes untouched', () => {
  const { file, key, marker, space } = fixture();
  const before = readFileSync(file);
  const required = compactionRequiredFreeBytes(space);
  expect(required).toBe(before.length - space.freePages * space.pageSize + WAL_SIZE_LIMIT_BYTES);
  const available = required - 1;
  requestCompaction(file);
  const started = vi.fn();
  const outcome = compactIfRequested(file, key, { started, freeBytes: () => available });
  const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  expect(outcome).toEqual({
    state: 'skipped', reason: `Compaction needs ${gib(required)} of free disk space. Only ${gib(available)} is available.`,
  });
  expect(started).not.toHaveBeenCalled();
  expect(readFileSync(file).equals(before)).toBe(true);
  expect(existsSync(marker)).toBe(false);
  expect(compactIfRequested(file, key, { started })).toBeNull();
});

it('refuses the swap when another connection writes WAL frames after the checkpoint', () => {
  const { file, key, staging, rows } = fixture();
  const writer = openKeyed(file, key);
  try {
    requestCompaction(file);
    const outcome = compactIfRequested(file, key, {
      started: () => writer.exec("INSERT INTO meta VALUES ('concurrent', 'committed')"),
    });
    expect(outcome).toMatchObject({ state: 'failed', error: expect.stringContaining('WAL') });
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
    expect(existsSync(staging)).toBe(false);
  } finally { writer.close(); }

  const db = openKeyed(file, key);
  try {
    expect(checksum(db)).toBe(rows);
    expect(db.prepare("SELECT value FROM meta WHERE key = 'concurrent'").pluck().get()).toBe('committed');
    expect(databaseSpace(db).freePages).toBeGreaterThan(0);
  } finally { db.close(); }
  expect(compactIfRequested(file, key, { started: vi.fn() })).toBeNull();
});

// Keep the copy running long enough to kill it after the staging file appears.
const INTERRUPT_LIVE_ROWS = 16_384;
const STAGING_POLL_MS = 5;
const INTERRUPT_TIMEOUT_MS = 30_000;
it('survives a killed copy and removes its staging files on the next launch without a request', async () => {
  const { file, key, staging, rows } = fixture(INTERRUPT_LIVE_ROWS);
  const script = `
    const Database = require('better-sqlite3-multiple-ciphers');
    const [file, key, staging, fastKey] = process.argv.slice(1);
    const db = new Database(file);
    db.pragma("cipher='chacha20'");
    db.pragma(fastKey);
    db.pragma("hexkey='" + key + "'");
    db.prepare('VACUUM INTO ?').run(staging);
    db.close();
  `;
  const child = spawn(process.execPath, ['--input-type=commonjs', '-e', script, file, key, staging, FAST_KEY_PRAGMA], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', windowsHide: true,
  });
  const exited = once(child, 'exit');
  while (!existsSync(staging) && child.exitCode === null && child.signalCode === null) await delay(STAGING_POLL_MS);
  expect(child.kill('SIGKILL')).toBe(true);
  await exited;
  expect(existsSync(staging)).toBe(true);

  const db = openKeyed(file, key);
  try { expect(checksum(db)).toBe(rows); }
  finally { db.close(); }
  expect(compactIfRequested(file, key, { started: vi.fn() })).toBeNull();
  expect(existsSync(staging)).toBe(false);
  expect(existsSync(`${staging}-journal`)).toBe(false);
}, INTERRUPT_TIMEOUT_MS);
