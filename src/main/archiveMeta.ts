import { type Db } from './activityDb';

export function readArchiveMeta<T>(db: Db, key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM archive_meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as T : fallback;
}
export function writeArchiveMeta(db: Db, key: string, value: unknown): void { db.prepare('INSERT INTO archive_meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)); }
