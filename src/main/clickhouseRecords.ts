import type { Statement } from 'better-sqlite3-multiple-ciphers';
import { validateClickHouseConfig, type ClickHouseConfig, type ClickHouseStoreName } from '@shared/clickhouse';
import { PRUNING_BEFORE_KEY } from './requestPrune';
import type { Db } from './activityDb';

/** Keyed records: triggers queue a reference on every insert or update; delivery reads the current row. `{r}` is the row alias. */
interface RecordSpec {
  kind: string; store: ClickHouseStoreName; table: string; key: string; at: string; trace: string; record: string;
  /** Record sent when captured content is included; `record` is the metadata-only form. */
  withContent?: string;
  /** Primary-key lookup for a queued key; the default compares `key`, which only some tables index. */
  lookup?: { where: string; params(key: string): unknown[] };
  /** Rows are also updated in columns the record leaves out; those updates queue nothing. */
  partial?: true;
}
const splitRevision = (key: string) => { const at = key.lastIndexOf(':'); return [key.slice(0, at), Number(key.slice(at + 1))]; };
const jsonOrText = (column: string) => `CASE WHEN json_valid(${column}) THEN json(${column}) ELSE ${column} END`;
// Totals carry an hour start (epoch ms) or, for day totals, a local day; 'utc' converts its local midnight to an instant.
const TOTAL_AT = "coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', json_extract({r}.total,'$.start')/1000.0,'unixepoch'), strftime('%Y-%m-%dT%H:%M:%fZ', json_extract({r}.total,'$.day'),'utc'))";
export const RECORD_SPECS: readonly RecordSpec[] = [
  { kind: 'request', store: 'requests', table: 'requests', key: 'CAST({r}.id AS TEXT)', at: "json_extract({r}.event,'$.at')", trace: "coalesce(json_extract({r}.event,'$.traceId'),'')", record: '{r}.event', lookup: { where: '{r}.id=?', params: (key) => [Number(key)] } },
  { kind: 'coverage', store: 'requests', table: 'usage_identities', partial: true, key: '{r}.key', at: '{r}.at', trace: "''",
    record: "json_object('source',{r}.source,'provider',{r}.provider,'client',{r}.client,'matched',{r}.matched,'matchable',json_extract({r}.event,'$.sessionId') IS NOT NULL OR {r}.upstream_id IS NOT NULL)" },
  { kind: 'eval-replay', store: 'evals', table: 'eval_replays', key: '{r}.id', at: '{r}.at', trace: "''", record: '{r}.summary' },
  { kind: 'request-settings', store: 'requests', table: 'request_settings', key: '{r}.hash', at: '{r}.first_at', trace: "''", record: `json_object('hash',{r}.hash,'firstAt',{r}.first_at,'settings',${jsonOrText('{r}.settings')})` },
  { kind: 'account-link', store: 'requests', table: 'account_links', key: '{r}.key', at: '{r}.updated_at', trace: "''", record: "json_object('provider',{r}.provider,'authIndex',{r}.auth_index,'credentialIdHash',{r}.credential_id,'accountKey',{r}.account_key)" },
  { kind: 'total', store: 'totals', table: 'activity_totals', key: '{r}.key', at: TOTAL_AT, trace: "''", record: `json_object('key',{r}.key,'total',json({r}.total))` },
  { kind: 'canary', store: 'drift', table: 'canary_results', key: '{r}.id', at: "json_extract({r}.result,'$.at')", trace: "''", record: '{r}.result' },
  { kind: 'thinking-test', store: 'evals', table: 'thinking_test_runs', key: '{r}.id', at: "json_extract({r}.test,'$.startedAt')", trace: "''", record: `json_object('id',{r}.id,'settingKey',{r}.setting_key,'test',json({r}.test))` },
  { kind: 'eval-case', store: 'evals', table: 'eval_cases', key: "{r}.id||':'||{r}.revision", at: '{r}.created_at', trace: "''", record: "json_remove({r}.snapshot,'$.capture')", withContent: '{r}.snapshot', lookup: { where: '{r}.id=? AND {r}.revision=?', params: splitRevision } },
  { kind: 'usage-sample', store: 'usage', table: 'clickhouse_mirror', key: '{r}.key', at: '{r}.at', trace: "''", record: '{r}.record' },
  { kind: 'usage-window', store: 'usage', table: 'clickhouse_mirror', key: '{r}.key', at: '{r}.at', trace: "''", record: '{r}.record' },
  { kind: 'usage-span', store: 'usage', table: 'clickhouse_mirror', key: '{r}.key', at: '{r}.at', trace: "''", record: '{r}.record' },
  { kind: 'conversation-title', store: 'titles', table: 'clickhouse_mirror', key: '{r}.key', at: '{r}.at', trace: "''", record: '{r}.record' },
];
export const recordSpec = (kind: string): RecordSpec | undefined => RECORD_SPECS.find((s) => s.kind === kind);
const sql = (expr: string, alias: string) => expr.replaceAll('{r}', alias);
// The mirror table holds several kinds; other tables hold one kind each.
const kindFilter = (spec: RecordSpec, alias: string) => spec.table === 'clickhouse_mirror' ? `${alias}.kind='${spec.kind}'` : '1';
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
/** Outbox columns for a record reference; the payload is read at delivery. */
const reference = (spec: RecordSpec, alias: string) => {
  const key = sql(spec.key, alias), at = `coalesce(${sql(spec.at, alias)},${NOW})`;
  return `'${spec.kind}',${key},'',${at},'','',NULL,length(CAST('${spec.kind}' AS BLOB))+length(CAST(${key} AS BLOB))+length(CAST(${at} AS BLOB))`;
};
const OUTBOX_COLUMNS = 'kind,record_key,trace_id,at,capture_state,record,content,bytes';

/** Usage history (main-process files) and conversation titles (other apps' data) are mirrored here for the same trigger path. */
const USAGE_TABLE = 'CREATE TABLE IF NOT EXISTS clickhouse_mirror (kind TEXT NOT NULL, key TEXT NOT NULL, at TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(kind,key))';
const ALL_CURSORS = JSON.stringify(Object.fromEntries(RECORD_SPECS.map((s) => [s.kind, 0])));

/** Adds record columns to v1 outbox state and (re)creates triggers; runs after every source table exists. */
export function installClickHouseRecords(db: Db): void {
  db.exec(USAGE_TABLE);
  db.exec('CREATE TABLE IF NOT EXISTS eval_replays (id TEXT PRIMARY KEY, at TEXT NOT NULL, summary TEXT NOT NULL)');
  db.exec('CREATE INDEX IF NOT EXISTS clickhouse_mirror_at ON clickhouse_mirror(kind, at)');
  const has = (table: string, column: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
  if (!has('clickhouse_outbox', 'record_key')) db.exec("ALTER TABLE clickhouse_outbox ADD COLUMN record_key TEXT NOT NULL DEFAULT ''");
  // Installs exporting before records existed backfill them once.
  if (!has('clickhouse_export', 'record_cursors')) db.exec(`ALTER TABLE clickhouse_export ADD COLUMN record_cursors TEXT NOT NULL DEFAULT '${ALL_CURSORS}'`);
  // Existing installations have already completed backfill for the original record kinds.
  if (!db.prepare("SELECT 1 FROM meta WHERE key='coverage-export'").get()) {
    db.exec(`UPDATE clickhouse_export SET record_cursors=json_set(record_cursors,'$.coverage',0)
      WHERE json_extract(config,'$.enabled') AND coalesce(json_extract(config,'$.stores.requests'),1);
      INSERT INTO meta VALUES ('coverage-export','1')`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS clickhouse_outbox_record ON clickhouse_outbox(kind,record_key)');
  syncRecordTriggers(db, validateClickHouseConfig(JSON.parse((db.prepare('SELECT config FROM clickhouse_export').get() as { config: string }).config)));
}

/** Triggers exist only for exporting stores, so writes cost nothing extra while export is off. */
export function syncRecordTriggers(db: Db, config: ClickHouseConfig): void {
  for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'clickhouse_record_*'").all() as { name: string }[]) db.exec(`DROP TRIGGER ${row.name}`);
  if (!config.enabled) return;
  // Only retention freezes queued rows. Explicit clears and reconciliation still remove their old references.
  if (config.stores.requests) db.exec(`CREATE TRIGGER clickhouse_record_prune BEFORE DELETE ON requests
    WHEN OLD.day < (SELECT value FROM meta WHERE key='${PRUNING_BEFORE_KEY}') BEGIN
    DELETE FROM clickhouse_outbox WHERE kind='request' AND record_key=CAST(OLD.id AS TEXT) AND record='';
    INSERT INTO clickhouse_outbox(kind,record_key,trace_id,at,capture_state,record,content,bytes)
      SELECT 'request',CAST(OLD.id AS TEXT),coalesce(json_extract(OLD.event,'$.traceId'),''),json_extract(OLD.event,'$.at'),'',
        OLD.event,NULL,length(CAST(OLD.event AS BLOB))
      WHERE changes()>0 OR OLD.id > (SELECT json_extract(record_cursors,'$.request') FROM clickhouse_export);
    END`);
  for (const spec of RECORD_SPECS) if (config.stores[spec.store]) for (const op of ['INSERT', 'UPDATE']) {
    const name = `clickhouse_record_${spec.kind.replaceAll('-', '_')}_${op.toLowerCase()}`;
    const changed = spec.partial && op === 'UPDATE'
      ? ` AND (${[spec.key, spec.at, spec.record].map((e) => `${sql(e, 'OLD')} IS NOT ${sql(e, 'NEW')}`).join(' OR ')})` : '';
    db.exec(`CREATE TRIGGER ${name} AFTER ${op} ON ${spec.table} WHEN ${kindFilter(spec, 'NEW')}${changed} BEGIN
 DELETE FROM clickhouse_outbox WHERE kind='${spec.kind}' AND record_key=${sql(spec.key, 'NEW')} AND record='';
 INSERT INTO clickhouse_outbox(${OUTBOX_COLUMNS}) VALUES(${reference(spec, 'NEW')});
END`);
  }
}

/** Restarts backfill (rowid per kind) for every kind, newly enabled stores, or kinds whose content was just included. */
export function restartRecordCursors(db: Db, prev: ClickHouseConfig, next: ClickHouseConfig, everything: boolean): void {
  const cursors = JSON.parse((db.prepare('SELECT record_cursors FROM clickhouse_export').get() as { record_cursors: string }).record_cursors) as Record<string, number>;
  for (const spec of RECORD_SPECS) {
    const contentAdded = !!spec.withContent && next.includeBodies && !prev.includeBodies;
    if (next.stores[spec.store] && (everything || !prev.stores[spec.store] || contentAdded)) cursors[spec.kind] = 0;
  }
  db.prepare('UPDATE clickhouse_export SET record_cursors=?').run(JSON.stringify(cursors));
}

// Each pass queues at most this many references per kind, keeping the worker transaction short.
const BACKFILL_CHUNK_ROWS = 5_000;
/** Queues references for existing rows; returns whether any kind still has rows left. */
export function backfillRecords(db: Db, config: ClickHouseConfig): boolean {
  const cursors = JSON.parse((db.prepare('SELECT record_cursors FROM clickhouse_export').get() as { record_cursors: string }).record_cursors) as Record<string, number>;
  for (const spec of RECORD_SPECS) {
    const from = cursors[spec.kind];
    if (from === undefined) continue;
    if (!config.stores[spec.store]) { delete cursors[spec.kind]; continue; }
    const { last, n } = db.prepare(`SELECT max(rowid) AS last, count(*) AS n FROM (SELECT rowid FROM ${spec.table} t WHERE rowid>? AND ${kindFilter(spec, 't')} ORDER BY rowid LIMIT ?)`).get(from, BACKFILL_CHUNK_ROWS) as { last: number | null; n: number };
    if (last === null) { delete cursors[spec.kind]; continue; }
    db.prepare(`INSERT INTO clickhouse_outbox(${OUTBOX_COLUMNS}) SELECT ${reference(spec, 't')} FROM ${spec.table} t
      WHERE t.rowid>? AND t.rowid<=? AND ${kindFilter(spec, 't')} AND NOT EXISTS (SELECT 1 FROM clickhouse_outbox o WHERE o.kind='${spec.kind}' AND o.record_key=${sql(spec.key, 't')} AND o.record='')`).run(from, last);
    // A short chunk reached the end of the table.
    if (n < BACKFILL_CHUNK_ROWS) delete cursors[spec.kind]; else cursors[spec.kind] = last;
  }
  db.prepare('UPDATE clickhouse_export SET record_cursors=?').run(JSON.stringify(cursors));
  return Object.keys(cursors).length > 0;
}

/** WHERE clause finding one queued record by key; each is a primary-key search (clickhouseRecords.test.ts). */
export const recordLookup = (spec: RecordSpec): string => `${sql(spec.lookup?.where ?? `${spec.key}=?`, 't')} AND ${kindFilter(spec, 't')}`;
export interface ResolvedRecord { record: string; trace: string; at: string; content: boolean }
/** A batch resolves up to a thousand records; compiling one costs more than reading it. */
const recordStatements = new WeakMap<Db, Map<string, Statement<unknown[]>>>();
/** Current value of a queued record, or null once the row is gone (pruned, cleared or replaced). */
export function resolveRecord(db: Db, kind: string, key: string, includeContent: boolean): ResolvedRecord | null {
  const spec = recordSpec(kind);
  if (!spec) return null;
  const content = includeContent && !!spec.withContent;
  let statements = recordStatements.get(db);
  if (!statements) recordStatements.set(db, statements = new Map());
  const cached = `${kind}:${content}`;
  let statement = statements.get(cached);
  if (!statement) {
    statement = db.prepare(`SELECT ${sql(content ? spec.withContent! : spec.record, 't')} AS record, ${sql(spec.trace, 't')} AS trace, coalesce(${sql(spec.at, 't')},${NOW}) AS at
      FROM ${spec.table} t WHERE ${recordLookup(spec)} LIMIT 1`);
    statements.set(cached, statement);
  }
  const row = statement.get(...(spec.lookup?.params(key) ?? [key])) as Omit<ResolvedRecord, 'content'> | undefined;
  return row ? { ...row, content } : null;
}

export type MirrorKind = 'usage-sample' | 'usage-window' | 'usage-span' | 'conversation-title';
export interface MirrorRecord { kind: MirrorKind; key: string; at: string; record: string }
/** Which mirror rows a push retires: rows it left out (older than `before`, when given), or none. A pushed record is never retired (#509). */
export type MirrorPrune = { before?: string } | null;
/** Mirrors records of one store's kinds; unchanged rows skip the update, so their triggers stay quiet. */
export function mirrorRecords(db: Db, config: ClickHouseConfig, store: ClickHouseStoreName, records: MirrorRecord[], prune: MirrorPrune): void {
  const kinds = RECORD_SPECS.filter((s) => s.store === store && s.table === 'clickhouse_mirror').map((s) => s.kind);
  const ofKinds = `kind IN (${kinds.map(() => '?').join(',')})`;
  // The source pushes everything again when export or its store turns on.
  if (!config.enabled || !config.stores[store]) { db.prepare(`DELETE FROM clickhouse_mirror WHERE ${ofKinds}`).run(...kinds); return; }
  const upsert = db.prepare('INSERT INTO clickhouse_mirror(kind,key,at,record) VALUES(?,?,?,?) ON CONFLICT(kind,key) DO UPDATE SET at=excluded.at,record=excluded.record WHERE record<>excluded.record');
  db.transaction(() => {
    for (const r of records) if (kinds.includes(r.kind)) upsert.run(r.kind, r.key, r.at, r.record);
    if (!prune) return;
    const id = (kind: string, key: string) => `${kind}\n${key}`;
    const pushed = new Set(records.map((r) => id(r.kind, r.key)));
    const candidates = prune.before === undefined
      ? db.prepare(`SELECT kind,key FROM clickhouse_mirror WHERE ${ofKinds}`).all(...kinds)
      : db.prepare(`SELECT kind,key FROM clickhouse_mirror WHERE ${ofKinds} AND at<?`).all(...kinds, prune.before);
    const remove = db.prepare('DELETE FROM clickhouse_mirror WHERE kind=? AND key=?');
    for (const row of candidates as { kind: string; key: string }[]) if (!pushed.has(id(row.kind, row.key))) remove.run(row.kind, row.key);
  }).immediate();
}
