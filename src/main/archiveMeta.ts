import { type Db } from './activityDb';
import { connectionStatements } from './connectionStatements';

const statementsFor = connectionStatements({
  read: 'SELECT value FROM archive_meta WHERE key = ?',
  write: 'INSERT INTO archive_meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
});

export function readArchiveMeta<T>(db: Db, key: string, fallback: T): T {
  const row = statementsFor(db).read.get(key) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as T : fallback;
}
export function writeArchiveMeta(db: Db, key: string, value: unknown): void { statementsFor(db).write.run(key, JSON.stringify(value)); }
