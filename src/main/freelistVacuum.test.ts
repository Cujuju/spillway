import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, expect, it, vi } from 'vitest';
import type { ActivityEvent } from '@shared/types';
import { openKeyed, type Db } from './activityDb';
import { ActivityLog } from './activityStore';
import { MAX_VACUUM_FREELIST_PAGES, requestVacuum, vacuumStep, VACUUM_SLICE_PAGES } from './freelistVacuum';

const dirs: string[] = [];
const tempDir = () => { const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-vacuum-')); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
/** Enough freed pages for several bounded steps. */
const FREED_PAGES = VACUUM_SLICE_PAGES * 4;
const freePages = (db: Db) => Number(db.pragma('freelist_count', { simple: true }));
function freedDb(): Db {
  const db = new Database(path.join(tempDir(), 'vacuum.db'));
  db.pragma('auto_vacuum = INCREMENTAL');
  db.exec('CREATE TABLE t(v BLOB)');
  const insert = db.prepare('INSERT INTO t VALUES (?)');
  const pageSize = Number(db.pragma('page_size', { simple: true }));
  db.transaction(() => { for (let i = 0; i < FREED_PAGES; i++) insert.run(Buffer.alloc(pageSize)); })();
  db.exec('DELETE FROM t');
  return db;
}

it('is the only code that runs incremental_vacuum', () => {
  const offenders = globSync('src/main/**/*.ts')
    .filter((file) => !file.endsWith('.test.ts') && path.basename(file) !== 'freelistVacuum.ts')
    .filter((file) => readFileSync(file, 'utf8').includes('incremental_vacuum'));
  expect(offenders).toEqual([]);
});

it('limits VACUUM to freelist maintenance, launch compaction and the one-time migration', () => {
  const allowed = new Set(['freelistVacuum.ts', 'activityCompaction.ts', 'activityDb.ts']);
  const offenders = globSync('src/main/**/*.ts')
    .filter((file) => !file.endsWith('.test.ts') && !allowed.has(path.basename(file)))
    .filter((file) => /\bVACUUM\b/.test(readFileSync(file, 'utf8')));
  expect(offenders).toEqual([]);
});

it('reclaims at most one slice per step', () => {
  const db = freedDb();
  try {
    const before = freePages(db);
    expect(before).toBeGreaterThan(VACUUM_SLICE_PAGES);
    expect(vacuumStep(db)).toBe(true);
    expect(before - freePages(db)).toBe(VACUUM_SLICE_PAGES);
  } finally { db.close(); }
});

it('skips vacuum above the freelist limit and runs a slice at the limit', async () => {
  const db = freedDb();
  try {
    let count = MAX_VACUUM_FREELIST_PAGES + 1;
    const pragma = db.pragma.bind(db);
    const spy = vi.spyOn(db, 'pragma').mockImplementation((name, options) =>
      name === 'freelist_count' ? count : pragma(name, options));
    expect(vacuumStep(db)).toBe(false);
    await expect(requestVacuum(db)).resolves.toBeUndefined();
    expect(spy.mock.calls.some(([name]) => name.includes('incremental_vacuum'))).toBe(false);

    count = MAX_VACUUM_FREELIST_PAGES;
    vacuumStep(db);
    expect(spy).toHaveBeenCalledWith(`incremental_vacuum(${VACUUM_SLICE_PAGES})`);
  } finally { db.close(); }
});

it('drains in steps that yield to queued work, sharing one run per connection', async () => {
  const db = freedDb();
  try {
    const run = requestVacuum(db);
    expect(requestVacuum(db)).toBe(run);
    expect(freePages(db)).toBeGreaterThan(0);
    const seen: number[] = [];
    let done = false;
    const sample = () => { if (done) return; seen.push(freePages(db)); setImmediate(sample); };
    setImmediate(sample);
    await run;
    done = true;
    expect(freePages(db)).toBe(0);
    expect(seen.filter((n) => n > 0).length).toBeGreaterThan(1);
  } finally { db.close(); }
});

it('stops when its connection closes', async () => {
  const db = freedDb();
  const run = requestVacuum(db);
  db.close();
  await expect(run).resolves.toBeUndefined();
});

it('reclaims a retention prune\'s pages once its bounded delete steps finish', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'activity.db');
  const key = 'ab'.repeat(32);
  const log = new ActivityLog({ activityDb: file, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  let reader: Db | undefined;
  try {
    const at = new Date(Date.now() - 20 * 86_400_000).toISOString();
    const events = Array.from({ length: FREED_PAGES }, (_, i): ActivityEvent => ({
      at, requestId: `r${i}`, source: 'client-log', upstreamId: `r${i}`, sessionId: 's', provider: 'claude', model: 'opus', client: 'claude-cli',
      authIndex: null, selectionId: null, stream: true, failed: true, statusCode: 500, error: 'x'.repeat(4_096), latencyMs: 0, ttftMs: null,
      inputTokens: 1, outputTokens: 1, cachedTokens: 0, cacheWriteTokens: 0, movedFrom: null, userAgent: null,
    }));
    log.importBatch('log', 'state', events);
    reader = openKeyed(file, key, { readonly: true });
    let peak = 0;
    const sample = setInterval(() => { peak = Math.max(peak, freePages(reader!)); }, 0);
    await log.setRetention(10);
    clearInterval(sample);
    expect(peak).toBeGreaterThan(VACUUM_SLICE_PAGES);
    expect(freePages(reader)).toBe(0);
  } finally { reader?.close(); log.close(); }
});
