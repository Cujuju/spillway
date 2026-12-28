import { createHash } from 'node:crypto';
import { CAPTURE_BODY_LIMIT } from '@shared/archive';
import type { ActivityEvent } from '@shared/types';
import type { Db } from './activityDb';
import { ARCHIVE_TRACE } from './archiveStore';
import { decodedPreview, type WireDetail } from './archiveStreams';
import type { HistorySource } from './clickhouseHistory';
import { clickhouseRequest, clickhouseTable } from './clickhouseHttp';
import { CLICKHOUSE_SCHEMA_VERSION, CLICKHOUSE_SINGLE_FACT_BYTES } from './clickhouseLine';
import { CDC_PIECE_THREAD, CLICKHOUSE_BASE64_WIRE, CLICKHOUSE_CDC_WIRE, CLICKHOUSE_CDC_WIRE_VERSION, CLICKHOUSE_RAW_WIRE, CLICKHOUSE_RAW_WIRE_VERSION, CLICKHOUSE_WIRE_VERSION } from './clickhouseWire';
import type { SharedCaptures, TestCapture, TestExchange } from './thinkingTestPlan';
import { identityKey } from './usageLedger';

// Leave room in an 8 KiB URL for escaping, 128-character trace IDs or decimal UInt64s.
const TRACE_BATCH = 48, PIECE_BATCH = 256;
// Bound the whole dialog lookup, including retries with replacement candidates.
const PLAN_READ_MS = 30_000;
const UNAVAILABLE = 'ClickHouse captures unavailable';
const INCOMPLETE = 'incomplete ClickHouse capture';

type Ref = [id: string, offset: number, length: number];
type Fact = {
  revision: string; trace_id: string; capture_state: string; thread_id: string; schema_version: number; kind: string; refs: Ref[]; record_json: string;
};
type Metadata = Omit<TestExchange, 'request' | 'response'>;
type Terminal = Metadata & WireDetail & { captureId: string; epoch: string; captureEpoch?: string };
type Chunk = { offset: number; rawBytes: number; sequence: number; base64: boolean; thread: string; refs: Ref[] };
const validSize = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= CAPTURE_BODY_LIMIT;
function check(ok: unknown): asserts ok { if (!ok) throw new Error(INCOMPLETE); }
function decodeBase64(text: string) {
  const bytes = Buffer.from(text, 'base64');
  check(bytes.toString('base64') === text);
  return bytes;
}
function referenceSize(refs: Ref[]) {
  let total = 0;
  for (const [id, offset, length] of refs) {
    check(typeof id === 'string' && /^[1-9][0-9]*$/.test(id) && validSize(offset) && validSize(length));
    total += length;
    check(validSize(total));
  }
  return total;
}
function bytesFor(refs: Ref[], pieces: Map<string, Buffer>) {
  return Buffer.concat(refs.map(([id, start, length]) => {
    const piece = pieces.get(id);
    check(piece && start + length <= piece.length);
    return piece.subarray(start, start + length);
  }));
}

type Side = 'request' | 'response';
/** Newest included revision per journal sequence, bound to the terminal's capture and epoch. */
function wireChunks(facts: Fact[], end: Terminal, side: Side): Chunk[] {
  check(end.captureId && end.epoch && validSize(end[`${side}Bytes`]));
  const seen = new Set<number>(), chunks: Chunk[] = [];
  for (const fact of facts) {
    if (fact.kind !== 'capture-chunk') continue;
    const record = JSON.parse(fact.record_json);
    if (record.captureId !== end.captureId || record.epoch !== end.epoch || seen.has(record.sequence)) continue;
    const base64 = fact.schema_version === CLICKHOUSE_WIRE_VERSION;
    const cdc = fact.schema_version === CLICKHOUSE_CDC_WIRE_VERSION;
    check((base64 && record.representation === CLICKHOUSE_BASE64_WIRE) ||
      (cdc && record.representation === CLICKHOUSE_CDC_WIRE) ||
      (fact.schema_version === CLICKHOUSE_RAW_WIRE_VERSION && record.representation === CLICKHOUSE_RAW_WIRE));
    const { direction, offset } = cdc ? record : record.chunk;
    if (direction !== side) continue;
    const { sequence, rawBytes } = record;
    check(Number.isSafeInteger(sequence) && sequence > 0 && validSize(rawBytes));
    check(fact.refs.every(([, start]) => start === 0) && (cdc || fact.refs.length === Number(rawBytes > 0)));
    check(referenceSize(fact.refs) === (base64 ? Math.ceil(rawBytes / 3) * 4 : rawBytes));
    seen.add(sequence);
    chunks.push({ sequence, rawBytes, offset, base64, thread: cdc ? CDC_PIECE_THREAD : fact.thread_id, refs: fact.refs });
  }
  let size = 0;
  for (const chunk of chunks.sort((a, b) => a.sequence - b.sequence)) {
    check(chunk.offset === size);
    size += chunk.rawBytes;
  }
  check(size > 0 && size === end[`${side}Bytes`]);
  return chunks;
}

function wireText(end: Terminal, side: Side, chunks: Chunk[], pieces: Map<string, Buffer>) {
  const stream = Buffer.concat(chunks.map(c => {
    const stored = bytesFor(c.refs, pieces);
    const bytes = c.base64 ? decodeBase64(stored.toString()) : stored;
    check(bytes.length === c.rawBytes);
    return bytes;
  }));
  check(createHash('sha256').update(stream).digest('hex') === end[`${side}Sha256`]);
  const result = decodedPreview(stream, end[`${side}Encoding`] ?? '');
  check(result.decoded && !result.limited);
  return result.text;
}

/** Read sampled request pieces. Only contextual review needs the final reply. */
export class ClickHouseTestCaptures implements SharedCaptures {
  private pending = new Map<string, Map<string, TestCapture[]>>();
  private originByKey;
  private signal: AbortSignal;
  private unavailable = false;
  constructor(db: Db, private source: HistorySource, signal: AbortSignal) {
    this.originByKey = db.prepare('SELECT origin FROM extra_requests WHERE key=?').pluck();
    this.signal = AbortSignal.any([signal, AbortSignal.timeout(PLAN_READ_MS)]);
  }
  origin(e: ActivityEvent) {
    const source = this.originByKey.get(identityKey(e)) as string | undefined;
    return source === this.source.local ? undefined : source;
  }
  queue(origin: string | undefined, trace: string, capture: TestCapture) {
    if (typeof trace !== 'string' || !ARCHIVE_TRACE.test(trace)) return;
    const source = origin ?? this.source.local;
    const traces = this.pending.get(source) ?? new Map<string, TestCapture[]>();
    this.pending.set(source, traces);
    const list = traces.get(trace) ?? [];
    list.push(capture);
    traces.set(trace, list);
  }

  private async query<T>(sql: string, params: Record<string, string>) {
    if (this.unavailable) throw new Error(UNAVAILABLE);
    const { config, credentials } = this.source;
    try {
      const raw = await clickhouseRequest(config, credentials, sql + ' FORMAT JSONEachRow', this.signal,
        { params, maxBytes: CLICKHOUSE_SINGLE_FACT_BYTES });
      return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
    } catch (error) {
      if (error instanceof Error && error.message.includes('response exceeded limit')) throw new Error(INCOMPLETE);
      this.unavailable = true;
      throw new Error(UNAVAILABLE);
    }
  }

  async load() {
    for (const [origin, traces] of this.pending) {
      const ids = [...traces.keys()];
      for (let i = 0; i < ids.length; i += TRACE_BATCH) {
        await this.lookup(origin, traces, ids.slice(i, i + TRACE_BATCH));
      }
    }
  }

  private async lookup(origin: string, traces: Map<string, TestCapture[]>, ids: string[]): Promise<void> {
    const table = clickhouseTable(this.source.config);
    let rows: Fact[];
    try {
      rows = await this.query<Fact>(`SELECT trace_id, thread_id, schema_version, kind, capture_state, record_json, toString(seq) AS revision,
  arrayMap(p -> (toString(p.1), p.2, p.3), request_pieces) AS refs
FROM ${table} FINAL
WHERE source_id={origin:String} AND trace_id IN {traces:Array(String)}
  AND (kind='capture-end' OR (kind IN ('capture','snapshot','capture-chunk') AND content_policy='included'))
ORDER BY seq DESC`, { origin, traces: `[${ids.map(id => `'${id}'`).join(',')}]` });
    } catch {
      if (!this.unavailable && ids.length > 1) {
        const middle = Math.floor(ids.length / 2);
        await this.lookup(origin, traces, ids.slice(0, middle));
        return this.lookup(origin, traces, ids.slice(middle));
      }
      for (const id of ids) for (const c of traces.get(id)!) c.gap = { reason: this.unavailable ? UNAVAILABLE : INCOMPLETE };
      return;
    }
    const byTrace = new Map<string, Fact[]>();
    for (const row of rows) {
      const list = byTrace.get(row.trace_id) ?? [];
      list.push(row);
      byTrace.set(row.trace_id, list);
    }
    for (const id of ids) {
      const facts = byTrace.get(id) ?? [];
      const terminal = facts.find(f => f.kind !== 'capture-chunk');
      if (!terminal) continue;
      const wire = terminal.kind === 'capture-end';
      if (wire && !facts.some(f => f.kind === 'capture-chunk')) continue;
      try {
        const meta: Terminal = JSON.parse(terminal.record_json);
        check(terminal.capture_state === 'complete' && meta.state === 'complete');
        const chunks = wire ? wireChunks(facts, meta, 'request') : [];
        if (!wire) check(terminal.schema_version === CLICKHOUSE_SCHEMA_VERSION && referenceSize(terminal.refs) > 0);
        for (const c of traces.get(id)!) {
          c.metadata = meta;
          c.detail = reply => this.detail(origin, terminal, meta, chunks, reply ? facts : undefined);
        }
      } catch {
        for (const c of traces.get(id)!) c.gap = { reason: INCOMPLETE };
      }
    }
  }

  private async detail(origin: string, terminal: Fact, meta: Terminal, chunks: Chunk[], withReply?: Fact[]): Promise<TestExchange> {
    try {
      const table = clickhouseTable(this.source.config, 'pieces');
      if (withReply) {
        for (const fact of withReply) {
          if (fact.kind === 'capture-chunk') continue;
          const other = JSON.parse(fact.record_json);
          check(other.captureId === meta.captureId && (other.epoch ?? other.captureEpoch) === (meta.epoch ?? meta.captureEpoch));
        }
      }
      const replies = withReply && chunks.length ? wireChunks(withReply, meta, 'response') : [];
      const both = [...chunks, ...replies];
      const refs = chunks.length ? both.flatMap(c => c.refs) : terminal.refs;
      const ids = [...new Set(refs.map(([id]) => id))];
      const thread = chunks[0]?.thread ?? terminal.thread_id;
      check(both.every(c => c.thread === thread));
      const pieces = new Map<string, Buffer>();
      let storedBytes = 0;
      for (let i = 0; i < ids.length; i += PIECE_BATCH) {
        const batch = ids.slice(i, i + PIECE_BATCH);
        const rows = await this.query<{ piece: string; data: string }>(`SELECT toString(seq) AS piece, base64Encode(bytes) AS data
FROM ${table} FINAL WHERE source_id={origin:String} AND thread_id=base64Decode({thread:String}) AND seq IN {ids:Array(UInt64)}`,
          { origin, thread: Buffer.from(thread).toString('base64'), ids: `[${batch.join(',')}]` });
        check(rows.length === batch.length);
        for (const row of rows) {
          check(batch.includes(row.piece) && !pieces.has(row.piece));
          const bytes = decodeBase64(row.data);
          storedBytes += bytes.length;
          check(storedBytes <= CLICKHOUSE_SINGLE_FACT_BYTES);
          pieces.set(row.piece, bytes);
        }
      }
      if (chunks.length) {
        const request = wireText(meta, 'request', chunks, pieces);
        const reply = withReply ? { response: wireText(meta, 'response', replies, pieces), responseDecoded: true } : {};
        return { ...meta, request, requestDecoded: true, ...reply };
      }
      const request = new TextDecoder('utf-8', { fatal: true }).decode(bytesFor(refs, pieces));
      if (!withReply) return { ...meta, request };
      const rows = await this.query<{ response: string }>(`SELECT response FROM ${clickhouseTable(this.source.config)} FINAL
WHERE source_id={origin:String} AND trace_id={trace:String} AND seq={revision:UInt64}
  AND kind IN ('capture','snapshot') AND content_policy='included' LIMIT 2`,
      { origin, trace: terminal.trace_id, revision: terminal.revision });
      check(rows.length === 1 && typeof rows[0]?.response === 'string' && validSize(Buffer.byteLength(rows[0].response)));
      return { ...meta, request, response: rows[0].response };
    } catch {
      throw new Error(this.unavailable ? UNAVAILABLE : INCOMPLETE);
    }
  }
}
