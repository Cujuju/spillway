import Database from 'better-sqlite3-multiple-ciphers';
import type { Db } from './activityDb';

export function queryPlan(db: Db, sql: string): string[] {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
  return rows.map((row) => row.detail);
}

export function traceActivitySql(db: Db, key: string, work: (traced: Db) => void) {
  const reads: string[] = [], writes: string[] = [];
  const traced = new Database(db.name, { fileMustExist: true, verbose(sql) {
    if (typeof sql !== 'string') return;
    if (/^\s*(SELECT|WITH)\b/i.test(sql)) reads.push(sql);
    else if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)) writes.push(sql);
  } });
  try {
    traced.pragma("cipher='chacha20'");
    traced.pragma(`hexkey='${key}'`);
    work(traced);
    return { reads: [...reads], writes, changes: traced.prepare('SELECT total_changes()').pluck().get() };
  } finally { traced.close(); }
}
