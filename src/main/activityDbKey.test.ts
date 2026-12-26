import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { expect, it, vi } from 'vitest';
import { openActivityDb, openKeyed } from './activityDb';
import { FAST_KEY_PRAGMA, productionPragma } from './vitest.setup';

const KEY = 'ab'.repeat(32);
const PRODUCTION_KDF_ITERATIONS = 64_007;

it('derives keys at the full production cost outside the test setup', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'spillway-key-cost-'));
  const file = path.join(dir, 'activity.db');
  const production = vi.spyOn(Database.prototype, 'pragma').mockImplementation(productionPragma);
  const openWith = (iterations: string) => {
    const db = new Database(file);
    try {
      db.pragma("cipher='chacha20'");
      db.pragma(iterations);
      db.pragma(`hexkey='${KEY}'`);
      return db.prepare('SELECT count(*) FROM requests').pluck().get();
    } finally { db.close(); }
  };
  try {
    const db = openActivityDb(file, KEY);
    try { expect(Number(db.pragma('kdf_iter', { simple: true }))).toBe(PRODUCTION_KDF_ITERATIONS); }
    finally { db.close(); }
    expect(openWith(`kdf_iter = ${PRODUCTION_KDF_ITERATIONS}`)).toBe(0);
    expect(() => openWith(FAST_KEY_PRAGMA)).toThrow('file is not a database');
    production.mockRestore();
    expect(() => openKeyed(file, KEY)).toThrow('file is not a database');
  } finally { production.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
});
