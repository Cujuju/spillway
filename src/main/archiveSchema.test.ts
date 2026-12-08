import { expect, it } from 'vitest';
import { ActivityLog } from './activityStore';
import { openActivityDb, type Db } from './activityDb';
import { ArchiveStore } from './archiveStore';
import { event, logs, query, setup } from './traceStore.fixture';

/** Every table and index with its columns; triggers and FTS shadow tables included. */
const schema = (db: Db) => (db.prepare("SELECT type,name,tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all() as { type: string; name: string; tbl_name: string }[])
  .map((o) => ({ ...o, columns: o.type === 'table' ? (db.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY name`).all(o.name) as { name: string }[]).map((c) => c.name) : [] }));

it('searches trace text on a fresh database before the archive store exists, from the writer and a read-only reader', () => {
  const { log, config } = setup();
  log.append(event());
  const search = { ...query, text: 'needle' };
  expect(log.traceQuery(search).nodes).toEqual([]);
  const reader = new ActivityLog({ ...config, readonly: true });
  logs.unshift(reader);
  expect(reader.traceQuery(search).nodes).toEqual([]);
});

it('opens with the complete archive schema: constructing the archive store adds nothing', () => {
  const { log, config, edit } = setup();
  log.append(event());
  edit((db) => {
    const opened = schema(db);
    new ArchiveStore(db);
    expect(schema(db)).toEqual(opened);
  });
  const db = openActivityDb(config.activityDb, config.databaseKey);
  try { expect(db.prepare("SELECT 1 FROM pragma_table_info('archive_entries') WHERE name='search_key'").get()).toBeTruthy(); } finally { db.close(); }
});

it('upgrades a pre-piece archive to the fresh schema on open', () => {
  const { log, config, edit } = setup();
  log.append(event());
  let fresh: ReturnType<typeof schema> = [];
  edit((db) => {
    fresh = schema(db);
    db.exec(`DROP INDEX archive_entry_thread;
      ALTER TABLE archive_entries DROP COLUMN thread_id; ALTER TABLE archive_entries DROP COLUMN stored_bytes; ALTER TABLE archive_entries DROP COLUMN search_key;
      ALTER TABLE archive_pieces DROP COLUMN dict; ALTER TABLE archive_pieces DROP COLUMN sent_raw;
      ALTER TABLE archive_threads DROP COLUMN dict; ALTER TABLE archive_threads DROP COLUMN clickhouse_wire_version;`);
  });
  const db = openActivityDb(config.activityDb, config.databaseKey);
  try { expect(schema(db)).toEqual(fresh); } finally { db.close(); }
  const reader = new ActivityLog({ ...config, readonly: true });
  logs.unshift(reader);
  expect(reader.traceQuery({ ...query, text: 'needle' }).nodes).toEqual([]);
});
