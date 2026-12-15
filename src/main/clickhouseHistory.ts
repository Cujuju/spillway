import { CLICKHOUSE_BATCH_ROWS, type ClickHouseConfig, type ClickHouseCredentials } from '@shared/clickhouse';
import { clickhouseRequest, clickhouseTable } from './clickhouseHttp';
import { validateAnnotation } from './evalCaseCodec';
import { RECORD_SPECS } from './clickhouseRecords';
import type { Db } from './activityDb';

// Allow a full upload batch plus JSON escaping. Split pages containing several large eval snapshots.
const MAX_PAGE_BYTES = 32 * 1024 * 1024;
const TRACE_KINDS = ['attempt', 'snapshot', 'capture', 'capture-end', 'finalized'];
const KINDS = [...RECORD_SPECS.map(s => s.kind), ...TRACE_KINDS].filter(k => !['usage-window', 'usage-span'].includes(k));
interface Fact { source_id: string; seq: string; kind: string; record_key: string; trace_id: string; ms: string; payload: string }
interface Head { source_id: string; high: string; count: string }
export interface HistorySource { config: ClickHouseConfig; credentials?: ClickHouseCredentials; local: string }

const natural = (v: unknown) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid history sequence');
  return n;
};

/** Each source delivers in sequence order. A replayed page replaces keyed facts, never adds a second copy. */
export class HistoryFeed {
  private heads = new Map<string, Head>();
  constructor(private db: Db, private source: HistorySource) {
    db.exec(`CREATE TEMP TABLE facts (
      origin TEXT, kind TEXT, key TEXT, seq INTEGER, ms INTEGER, trace TEXT, record TEXT,
      PRIMARY KEY(kind,origin,key));
      CREATE INDEX temp.fact_trace ON facts(trace,kind);`);
  }

  private async query<T>(sql: string, params: Record<string, string | number>): Promise<T[]> {
    const { config, credentials } = this.source;
    const raw = await clickhouseRequest(config, credentials, sql + ' FORMAT JSONEachRow', new AbortController().signal,
      { params, maxBytes: MAX_PAGE_BYTES });
    return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
  }

  async refresh() {
    const table = clickhouseTable(this.source.config);
    const filter = `kind IN (${KINDS.map(k => `'${k}'`).join(',')})`;
    const heads = await this.query<Head>(`SELECT source_id, max(seq) AS high, uniqExact(seq) AS count FROM ${table}
WHERE ${filter} GROUP BY source_id`, {});
    const next = new Map<string, Head>();
    let changed = false;
    for (const head of heads) {
      const source = head.source_id;
      if (typeof source !== 'string' || !source || next.has(source)) throw new Error('Invalid history source');
      next.set(source, head);
      const high = natural(head.high), count = natural(head.count);
      const old = this.heads.get(source);
      if (old && old.high === head.high && old.count === head.count) continue;
      changed = true;
      const previous = old ? natural(old.high) : 0;
      const previousCount = old ? natural(old.count) : 0;
      if (high > previous && count > previousCount &&
        await this.load(source, table, filter, previous, high) === count - previousCount) continue;
      // Late delivery below the cursor, or rows removed on the server. Rebuild just this source.
      this.drop(source);
      if (await this.load(source, table, filter, 0, high) !== count) throw new Error('Incomplete ClickHouse history');
    }
    for (const source of this.heads.keys()) if (!next.has(source)) { changed = true; this.drop(source); }
    this.heads = next;
    return changed;
  }

  private async load(source: string, table: string, filter: string, after: number, high: number) {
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
      this.store(rows, source, after, high, ms, seq);
      count += rows.length;
      if (rows.length < limit) return count;
      const last = rows[rows.length - 1]!;
      ms = natural(last.ms);
      seq = natural(last.seq);
      limit = Math.min(CLICKHOUSE_BATCH_ROWS, limit * 2);
    }
  }

  private drop(source: string) { this.db.prepare('DELETE FROM facts WHERE origin=?').run(source); }

  private store(rows: Fact[], origin: string, after: number, high: number, time: number, cursor: number) {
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
        time = ms;
        cursor = seq;
      }
    })();
  }
}
