import { rmSync } from 'node:fs';
import { CLICKHOUSE_BATCH_ROWS, type ClickHouseConfig, type ClickHouseCredentials } from '@shared/clickhouse';
import { clickhouseRequest, clickhouseTable } from './clickhouseHttp';
import { validateAnnotation } from './evalCaseCodec';
import { RECORD_SPECS } from './clickhouseRecords';
import { openKeyed, type Db } from './activityDb';
import { identityKey } from './usageLedger';

// Allow a full upload batch plus JSON escaping. Split pages containing several large eval snapshots.
const MAX_PAGE_BYTES = 32 * 1024 * 1024;
const TRACE_KINDS = ['attempt', 'snapshot', 'capture', 'capture-end', 'finalized'];
const KINDS = [...RECORD_SPECS.map(s => s.kind), ...TRACE_KINDS].filter(k => !['usage-window', 'usage-span'].includes(k));
interface Fact { source_id: string; seq: string; kind: string; record_key: string; trace_id: string; ms: string; payload: string }
interface Head { source_id: string; high: string | number; count: string | number }
/** What arrived since the last merge. `identities` and `totals` hold this device's own keys, which rarely affect one. */
export interface HistoryDelta { changed: boolean; merge: boolean; identities: Set<string>; totals: Set<string> }
export const emptyDelta = (): HistoryDelta => ({ changed: false, merge: false, identities: new Set(), totals: new Set() });
/** Kinds the merge reads; views read the others directly. */
const MERGED_KINDS = ['request', 'coverage', 'total', 'usage-sample'];
/** Past this many own changes, merging again costs less than checking each. */
export const OWN_CHECK_LIMIT = 2_000;
export interface HistorySource { config: ClickHouseConfig; credentials?: ClickHouseCredentials; local: string }

const natural = (v: unknown) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid history sequence');
  return n;
};

/** Each source delivers in sequence order. A replayed page replaces keyed facts, never adds a second copy. */
export class HistoryFeed {
  private db: Db;
  constructor(reader: Db, private source: HistorySource, cache: { file: string; databaseKey: string }) {
    const { file, databaseKey } = cache;
    try { this.db = openKeyed(file, databaseKey); }
    catch (error) {
      const { code } = error as { code?: string };
      if (code !== 'SQLITE_NOTADB' && code !== 'SQLITE_CORRUPT') throw error;
      for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
      this.db = openKeyed(file, databaseKey);
    }
    const { config, local } = source;
    const identity = JSON.stringify([config.endpoint, config.database, config.tablePrefix, local]);
    const db = this.db;
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS facts (
          origin TEXT, kind TEXT, key TEXT, seq INTEGER, ms INTEGER, trace TEXT, record TEXT,
          PRIMARY KEY(kind,origin,key));
          CREATE INDEX IF NOT EXISTS fact_trace ON facts(trace,kind);
          CREATE TABLE IF NOT EXISTS heads (source_id TEXT PRIMARY KEY, high INTEGER, count INTEGER);
          CREATE TABLE IF NOT EXISTS destination (identity TEXT);`);
        if (db.prepare('SELECT identity FROM destination').pluck().get() !== identity) {
          db.exec('DELETE FROM facts; DELETE FROM heads; DELETE FROM destination');
          db.prepare('INSERT INTO destination VALUES (?)').run(identity);
        }
      })();
      // ATTACH inherits the reader's read-only open flags. KEY takes the bytes decoded by hexkey.
      reader.prepare('ATTACH DATABASE ? AS history KEY ?').run(file, Buffer.from(databaseKey, 'hex'));
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  private async query<T>(sql: string, params: Record<string, string | number>): Promise<T[]> {
    const { config, credentials } = this.source;
    const raw = await clickhouseRequest(config, credentials, sql + ' FORMAT JSONEachRow', new AbortController().signal,
      { params, maxBytes: MAX_PAGE_BYTES });
    return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
  }

  async refresh(delta: HistoryDelta): Promise<void> {
    const table = clickhouseTable(this.source.config);
    const filter = `kind IN (${KINDS.map(k => `'${k}'`).join(',')})`;
    const heads = await this.query<Head>(`SELECT source_id, max(seq) AS high, uniqExact(seq) AS count FROM ${table}
WHERE ${filter} GROUP BY source_id`, {});
    const stored = this.db.prepare('SELECT * FROM heads').all() as Head[];
    const previousHeads = new Map(stored.map(head => [head.source_id, head]));
    const next = new Set<string>();
    for (const head of heads) {
      const source = head.source_id;
      if (typeof source !== 'string' || !source || next.has(source)) throw new Error('Invalid history source');
      next.add(source);
      const high = natural(head.high), count = natural(head.count);
      const old = previousHeads.get(source);
      const previous = old ? natural(old.high) : 0;
      const previousCount = old ? natural(old.count) : 0;
      if (previousCount > 0 && previous === high && previousCount === count) continue;
      if (previousCount === 0 || high <= previous || count <= previousCount ||
        await this.load(source, table, filter, previous, high, delta) !== count - previousCount) {
        delta.merge = true;
        // A zero count marks a pending load so interrupted pages can be discarded on restart.
        this.drop(source, 'rebuild');
        if (await this.load(source, table, filter, 0, high) !== count) throw new Error('Incomplete ClickHouse history');
      }
      this.db.prepare('INSERT OR REPLACE INTO heads VALUES (?,?,?)').run(source, high, count);
    }
    for (const source of previousHeads.keys()) if (!next.has(source)) { delta.merge = true; this.drop(source, 'remove'); }
  }

  private async load(source: string, table: string, filter: string, after: number, high: number, delta?: HistoryDelta) {
    let limit = CLICKHOUSE_BATCH_ROWS;
    let ms = 0, seq = 0, count = 0;
    // Follow the table's sort key. Project annotations server-side so even included captures stay off this path.
    const sql = `SELECT source_id, seq, kind, record_key, trace_id, toUnixTimestamp64Milli(at) AS ms,
  if(kind='eval-case', concat('{"id":',JSONExtractRaw(record_json,'id'),',"revision":',JSONExtractRaw(record_json,'revision'),
    ',"createdAt":',JSONExtractRaw(record_json,'createdAt'),',"annotation":',JSONExtractRaw(record_json,'annotation'),'}'), record_json) AS payload
FROM ${table} FINAL
WHERE ${filter} AND source_id = {origin:String} AND seq > {after:UInt64} AND seq <= {high:UInt64}
  AND (at,seq) > (fromUnixTimestamp64Milli({ms:Int64}),{cursor:UInt64})
ORDER BY source_id, at, seq LIMIT {limit:UInt64}`;
    for (;;) {
      let rows: Fact[];
      try { rows = await this.query<Fact>(sql, { origin: source, after, high, limit, ms, cursor: seq }); }
      catch (error) {
        if (limit === 1 || !(error instanceof Error) || !error.message.includes('response exceeded limit')) throw error;
        limit = Math.ceil(limit / 2);
        continue;
      }
      this.store(rows, source, after, high, ms, seq, delta);
      count += rows.length;
      if (rows.length < limit) return count;
      const last = rows[rows.length - 1]!;
      ms = natural(last.ms);
      seq = natural(last.seq);
      limit = Math.min(CLICKHOUSE_BATCH_ROWS, limit * 2);
    }
  }

  private drop(source: string, mode: 'rebuild' | 'remove') {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM facts WHERE origin=?').run(source);
      if (mode === 'rebuild') this.db.prepare('INSERT OR REPLACE INTO heads VALUES (?,0,0)').run(source);
      else this.db.prepare('DELETE FROM heads WHERE source_id=?').run(source);
    })();
  }

  private note(delta: HistoryDelta, origin: string, kind: string, key: string, data: unknown) {
    if (origin !== this.source.local) {
      delta.changed = true;
      delta.merge ||= MERGED_KINDS.includes(kind);
    } else if (kind === 'request') delta.identities.add(identityKey(data as Parameters<typeof identityKey>[0]));
    else if (kind === 'coverage') delta.identities.add(key);
    else if (kind === 'total') delta.totals.add(key);
    delta.merge ||= delta.identities.size + delta.totals.size > OWN_CHECK_LIMIT;
  }

  private store(rows: Fact[], origin: string, after: number, high: number, time: number, cursor: number, delta?: HistoryDelta) {
    const put = this.db.prepare(`INSERT INTO facts VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(kind,origin,key) DO UPDATE SET seq=excluded.seq, ms=excluded.ms, trace=excluded.trace, record=excluded.record
      WHERE excluded.seq>facts.seq`);
    return this.db.transaction(() => {
      for (const row of rows) {
        const seq = natural(row.seq), ms = natural(row.ms);
        if (row.source_id !== origin || seq <= after || seq > high || ms < time || (ms === time && seq <= cursor) || !KINDS.includes(row.kind)
          || typeof row.record_key !== 'string' || typeof row.trace_id !== 'string' || typeof row.payload !== 'string') throw new Error('Invalid history row');
        const data = JSON.parse(row.payload);
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid history data');
        if (row.kind === 'thinking-test' && (typeof data.settingKey !== 'string' || !data.test?.setting ||
          !Array.isArray(data.test.results) || !Array.isArray(data.test.grades))) throw new Error('Invalid thinking test');
        if (row.kind === 'eval-case') validateAnnotation(data.annotation);
        if (row.kind === 'usage-sample' && (!data.used || typeof data.used !== 'object')) throw new Error('Invalid usage sample');
        const key = row.kind === 'request' ? JSON.stringify([row.record_key, ms])
          : row.kind === 'attempt' ? JSON.stringify([row.trace_id, data.requestId, ms]) : row.record_key || row.trace_id;
        put.run(origin, row.kind, key, seq, ms, row.trace_id, row.payload);
        if (delta) this.note(delta, origin, row.kind, key, data);
        time = ms;
        cursor = seq;
      }
    })();
  }
}
