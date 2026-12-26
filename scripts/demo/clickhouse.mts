import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';

import { zstdDecompressSync } from 'node:zlib';
// DESCRIBE types as ClickHouse 26 prints them: named tuples span lines.
const CLICKHOUSE_COLUMNS = { schema_version: 'UInt16', source_id: 'String', source_label: 'LowCardinality(String)', seq: 'UInt64', kind: 'LowCardinality(String)', record_key: 'String', trace_id: 'String', thread_id: 'String', at: "DateTime64(3, 'UTC')", capture_state: 'LowCardinality(String)', content_policy: 'LowCardinality(String)', request_pieces: 'Array(Tuple(\n    piece_seq UInt64,\n    offset UInt32,\n    length UInt32))', response: 'String', frames_json: 'String', record_json: 'String' };
const CLICKHOUSE_PIECE_COLUMNS = { source_id: 'String', thread_id: 'String', seq: 'UInt64', at: "DateTime64(3, 'UTC')", bytes: 'String' };
export interface DemoClickHouseRow { source_id: string; source_label?: string; seq: number; kind: string; at: string; record_key: string; trace_id?: string; thread_id?: string; response?: string; record_json: string; capture_state?: string; content_policy?: string; schema_version?: number; request_pieces?: { piece_seq: string | number; offset: number; length: number }[] }
interface DemoClickHousePiece { source_id: string; thread_id: string; seq: number | string; at: string; bytes: string | Buffer }

function readRawPieces(body: Buffer): DemoClickHousePiece[] {
  const pieces: DemoClickHousePiece[] = [];
  let offset = 0;
  const takeString = () => {
    let length = 0, scale = 1;
    for (;;) {
      const byte = body.readUInt8(offset++);
      length += (byte & 127) * scale;
      if (length > body.length) throw new Error('Invalid RowBinary string length');
      if (byte < 128) break;
      scale *= 128;
      if (scale > body.length) throw new Error('Invalid RowBinary string length');
    }
    const end = offset + length;
    if (end > body.length) throw new Error('Truncated RowBinary string');
    const data = body.subarray(offset, end);
    offset = end;
    return data;
  };
  while (offset < body.length) {
    const source_id = takeString().toString(), thread_id = takeString().toString();
    const seq = body.readBigUInt64LE(offset).toString(); offset += 8;
    const at = new Date(Number(body.readBigInt64LE(offset))).toISOString(); offset += 8;
    pieces.push({ source_id, thread_id, seq, at, bytes: takeString() });
  }
  return pieces;
}
const asLines = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n');
// Exported `at` is UTC text without a zone suffix; the column is DateTime64(3, 'UTC').
const atMs = (at: string) => Date.parse(/(Z|[+-]\d\d:\d\d)$/.test(at) ? at : `${at.replace(' ', 'T')}Z`);

const rawJsonField = (obj: Record<string, unknown>, key: string) => (Object.hasOwn(obj, key) ? JSON.stringify(obj[key]) : '');
const strJsonField = (obj: Record<string, unknown>, key: string) => (typeof obj[key] === 'string' ? obj[key] : '');
const numJsonField = (obj: Record<string, unknown>, key: string) => (typeof obj[key] === 'number' && Number.isFinite(obj[key]) ? obj[key] : null);

function selectActivity(sql: string, params: URLSearchParams, facts: DemoClickHouseRow[]): string | undefined {
  if (sql.includes('WHERE kind IN (')) {
    const kinds = new Set(sql.split('WHERE kind IN (')[1]!.split(')')[0]!.replaceAll("'", '').split(','));
    const rows = [...new Map(facts.filter(f => kinds.has(f.kind)).map(f => [JSON.stringify([f.source_id, f.seq]), f])).values()];
    if (sql.startsWith('SELECT source_id, max(seq) AS high')) {
      const heads = new Map<string, { source_id: string; high: number; count: number }>();
      for (const { source_id, seq } of rows) {
        const h = heads.get(source_id) ?? { source_id, high: 0, count: 0 };
        h.high = Math.max(h.high, seq);
        h.count++;
        heads.set(source_id, h);
      }
      return asLines([...heads.values()]);
    }
    if (sql.startsWith('SELECT source_id, seq, kind, record_key,')) {
      const ms = Number(params.get('param_ms')), cursor = Number(params.get('param_cursor'));
      return asLines(rows.filter(f => f.source_id === params.get('param_origin')
        && f.seq > Number(params.get('param_after')) && f.seq <= Number(params.get('param_high'))
        && (atMs(f.at) > ms || (atMs(f.at) === ms && f.seq > cursor)))
        .sort((a, b) => atMs(a.at) - atMs(b.at) || a.seq - b.seq).slice(0, Number(params.get('param_limit')))
        .map(f => ({ ...f, payload: f.record_json, trace_id: f.trace_id ?? '', ms: atMs(f.at) })));
    }
  }
  const planRequests = sql.startsWith("SELECT source_id, toUnixTimestamp64Milli(at) AS ms,\n  JSONExtractString(record_json, 'source'),");
  const planSamples = sql.startsWith("SELECT source_id, toUnixTimestamp64Milli(at) AS ms,\n  JSONExtractString(record_json, 'at'),\n  JSONExtractRaw(record_json, 'used'),");
  const planLinks = sql.startsWith("SELECT DISTINCT source_id, JSONExtractRaw(record_json, 'accounts') AS accounts FROM (\n");
  const planAccountLinks = sql.startsWith('SELECT DISTINCT source_id, record_json FROM (\n');
  const compact = planRequests || planSamples;
  const group = sql.startsWith("SELECT formatDateTime(at, '%F', {zone:String}) AS day,") && sql.includes('GROUP BY day, authIndex, client, source, reasoningEffort, failed');
  const records = sql.startsWith('SELECT record_json FROM (\n') && sql.includes('ORDER BY at DESC, seq DESC, source_id, record_key');
  const exists = /^SELECT 1 AS present FROM `\w+`\.`\w+_facts`\n/.test(sql);
  const kind = params.get('param_kind');
  const limit = Number(params.get('param_limit'));
  const suffix = compact ? 'LIMIT {limit:UInt64} FORMAT JSONCompactEachRow' : 'LIMIT {limit:UInt64} FORMAT JSONEachRow';
  if (planAccountLinks) {
    const start = Number(params.get('param_start')), to = Number(params.get('param_to'));
    const remoteOnly = sql.includes('AND source_id != {local:String}');
    const local = params.get('param_local');
    if (kind !== 'account-link' || !sql.endsWith(suffix) || !Number.isFinite(start) || !Number.isFinite(to) || !Number.isSafeInteger(limit) || limit < 1) return;
    const latest = new Map<string, DemoClickHouseRow>();
    for (const row of facts) {
      if (row.kind !== 'account-link') continue;
      if (remoteOnly && row.source_id === local) continue;
      const ms = atMs(row.at);
      if (ms >= to) continue;
      const bucket = ms >= start ? row.seq : 0;
      const key = JSON.stringify([row.source_id, row.record_key, bucket]);
      const prev = latest.get(key);
      if (!prev || row.seq > prev.seq) latest.set(key, row);
    }
    const seen = new Set<string>();
    const out: { source_id: string; record_json: string }[] = [];
    for (const row of latest.values()) {
      const dedupeKey = `${row.source_id}\0${row.record_json}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({ source_id: row.source_id, record_json: row.record_json });
      if (out.length >= limit) break;
    }
    return asLines(out);
  }
  const from = Number(params.get('param_from')), to = Number(params.get('param_to'));
  if (!sql.includes('WHERE kind = {kind:String} AND at >= fromUnixTimestamp64Milli({from:Int64}) AND at < fromUnixTimestamp64Milli({to:Int64})')
    || !sql.endsWith(suffix) || !params.has('param_from') || !params.has('param_to')
    || !Number.isFinite(from) || !Number.isFinite(to) || !Number.isSafeInteger(limit) || limit < 1
    || (kind !== 'request' && !(records && kind === 'total') && !((planSamples || planLinks) && kind === 'usage-sample'))) return;
  if (!exists && (!(group || records || planRequests || planSamples || planLinks)
    || !sql.includes(`ORDER BY seq DESC LIMIT 1 BY source_id, record_key${kind === 'request' ? ', at' : ''}\n`))) return;
  const local = params.get('param_local');
  const localOnly = planRequests && sql.includes('AND source_id = {local:String}');
  const remoteOnly = (planRequests || planSamples || planLinks) && sql.includes('AND source_id != {local:String}');
  const matching = facts.filter((row) => {
    const at = atMs(row.at);
    if (localOnly && row.source_id !== local) return false;
    if (remoteOnly && row.source_id === local) return false;
    return row.kind === kind && at >= from && at < to;
  });
  if (exists) return asLines(matching.length ? [{ present: 1 }] : []);
  const newest = new Map<string, DemoClickHouseRow>();
  for (const row of matching) {
    const key = JSON.stringify([row.source_id, row.record_key, kind === 'request' ? atMs(row.at) : 0]);
    const previous = newest.get(key);
    if (!previous || row.seq > previous.seq) newest.set(key, row);
  }
  if (planLinks) {
    const seen = new Set<string>();
    const links: { source_id: string; accounts: string }[] = [];
    for (const row of newest.values()) {
      const parsed = JSON.parse(row.record_json) as Record<string, unknown>;
      if (!Object.hasOwn(parsed, 'accounts')) continue;
      const accounts = JSON.stringify(parsed.accounts);
      const dedupeKey = `${row.source_id}\0${accounts}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      links.push({ source_id: row.source_id, accounts });
      if (links.length >= limit) break;
    }
    return asLines(links);
  }
  if (records || planRequests || planSamples) {
    const sorted = [...newest.values()].sort((a, b) => atMs(b.at) - atMs(a.at) || b.seq - a.seq
      || a.source_id.localeCompare(b.source_id) || a.record_key.localeCompare(b.record_key));
    if (records) return asLines(sorted.slice(0, limit).map(({ record_json }) => ({ record_json })));
    if (planSamples) {
      return asLines(sorted.slice(0, limit).map(({ record_json, source_id, at }) => {
        const s = JSON.parse(record_json) as Record<string, unknown>;
        return [source_id, String(atMs(at)), strJsonField(s, 'at'), rawJsonField(s, 'used'), rawJsonField(s, 'resets'), rawJsonField(s, 'observed')];
      }));
    }
    const out: unknown[][] = [];
    for (const { record_json, source_id, source_label, at } of sorted) {
      const e = JSON.parse(record_json) as Record<string, unknown>;
      const authIndex = strJsonField(e, 'authIndex'), provider = strJsonField(e, 'provider'), reqAt = strJsonField(e, 'at');
      if (!authIndex || !provider || !reqAt) continue;
      out.push([
        source_id, String(atMs(at)), strJsonField(e, 'source'), reqAt, provider, strJsonField(e, 'requestId'),
        authIndex, strJsonField(e, 'effectiveModel'), strJsonField(e, 'model'),
        numJsonField(e, 'costUsd'), numJsonField(e, 'latencyMs'),
        numJsonField(e, 'inputTokens'), numJsonField(e, 'outputTokens'), numJsonField(e, 'cachedTokens'),
        numJsonField(e, 'cacheWriteTokens'), numJsonField(e, 'cacheWrite1hTokens'), numJsonField(e, 'cacheWriteLongTokens'),
        strJsonField(e, 'tier'),
        source_label ?? '',
        strJsonField(e, 'accountKey'),
      ]);
      if (out.length >= limit) break;
    }
    return asLines(out);
  }
  const zone = params.get('param_zone');
  if (!zone) return;
  const format = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const counts = new Map<string, { day: string; authIndex: string; client: string; source: string; reasoningEffort: string; failed: number; requests: number }>();
  for (const row of newest.values()) {
    const event = JSON.parse(row.record_json) as Record<string, unknown>;
    const stringField = (key: string) => typeof event[key] === 'string' ? event[key] : '';
    const day = format.format(new Date(atMs(row.at)));
    const group = { day, authIndex: stringField('authIndex'), client: stringField('client'), source: stringField('source'),
      reasoningEffort: stringField('reasoningEffort'), failed: Number(event.failed === true) };
    const key = JSON.stringify(group);
    const current = counts.get(key) ?? { ...group, requests: 0 };
    current.requests++;
    counts.set(key, current);
  }
  return asLines([...counts.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, limit)
    .map((row) => ({ ...row, requests: String(row.requests) })));
}

function selectCaptures(sql: string, params: URLSearchParams, rows: Map<string, DemoClickHouseRow>, pieces: Map<string, DemoClickHousePiece>) {
  const origin = params.get('param_origin');
  if (sql.startsWith('SELECT trace_id, thread_id, toString(seq) AS fact_seq')) {
    const ids = new Set<string>(JSON.parse(params.get('param_traces')!.replaceAll("'", '"')));
    return asLines([...rows.values()].filter(row => row.source_id === origin && ids.has(row.trace_id ?? '') &&
      (row.kind === 'capture-end' || (['capture', 'snapshot', 'capture-chunk'].includes(row.kind) && row.content_policy === 'included')))
      .sort((a, b) => b.seq - a.seq)
      .map(({ trace_id, thread_id, seq, schema_version, kind, capture_state, record_json, request_pieces }) => ({
        trace_id, thread_id, fact_seq: String(seq), schema_version, kind, capture_state, record_json,
        refs: request_pieces?.map(p => [String(p.piece_seq), p.offset, p.length]) ?? [],
      })));
  }
  if (sql.startsWith('SELECT toString(seq) AS piece,')) {
    const thread = Buffer.from(params.get('param_thread')!, 'base64').toString();
    return asLines(params.get('param_ids')!.slice(1, -1).split(',').flatMap(piece => {
      const row = pieces.get(`${origin}:${piece}`);
      return row?.thread_id === thread ? [{ piece, data: Buffer.from(row.bytes).toString('base64') }] : [];
    }));
  }
  if (sql.startsWith('SELECT response FROM ')) {
    const row = rows.get(`${origin}:${params.get('param_fact')}`);
    return asLines(row?.trace_id === params.get('param_trace') && row.content_policy === 'included' ? [{ response: row.response }] : []);
  }
  return undefined;
}

/** Loopback-only synthetic destination; rows models SELECT FINAL, requests retains physical retry duplicates. */
export async function startDemoClickHouse() {
  const requests: { url: string; sql: string; user: string | undefined; key: string | undefined; contentType?: string; encoding?: string }[] = [];
  const pieces = new Map<string, DemoClickHousePiece>();
  const rows = new Map<string, DemoClickHouseRow>();
  const facts: DemoClickHouseRow[] = [];
  const addRows = (records: DemoClickHouseRow[]) => {
    for (const row of records) { facts.push(row); rows.set(`${row.source_id}:${row.seq}`, row); }
  };
  const events = new EventEmitter();
  const behavior = { schemaVersion: 2, sorting: 'source_id, at, seq', partition: 'toYYYYMM(at)', status: 200, body: '', partialRows: -1, disconnect: false, schema: true, delayMs: 0, insertStatus: 200, insertBody: '', insertExceptionCode: '', insertDisconnect: false, insertDelayMs: 0, engine: 'ReplacingMergeTree PARTITION BY toYYYYMM(at) ORDER BY (source_id, at, seq) SETTINGS index_granularity = 8192' };
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of req) { chunks.push(Buffer.from(chunk)); size += chunk.length; if (size > 9 * 1024 * 1024) { res.writeHead(413).end(); return; } }
      const raw = Buffer.concat(chunks);
      const encoding = req.headers['content-encoding'], contentType = req.headers['content-type'];
      const body = encoding === 'zstd' ? zstdDecompressSync(raw) : raw;
      const params = new URL(req.url ?? '', 'http://127.0.0.1').searchParams;
      const binaryQuery = params.get('query');
      const sql = binaryQuery ?? body.toString();
      const isPieces = /_pieces[`']/.test(sql);
      const binary = isPieces && Boolean(binaryQuery) && sql.endsWith(' FORMAT RowBinary');
      requests.push({ url: req.url ?? '', sql, user: req.headers['x-clickhouse-user'] as string | undefined, key: req.headers['x-clickhouse-key'] as string | undefined, contentType, encoding });
      if (sql.startsWith('INSERT')) events.emit('insert', sql);
      const respond = () => {
        if (sql.startsWith('INSERT')) {
          const take = <T,>(rows: T[]) => behavior.partialRows < 0 ? rows : rows.slice(0, behavior.partialRows);
          if (binary) {
            if (contentType !== 'application/octet-stream') { res.writeHead(415).end(); return; }
            for (const row of take(readRawPieces(body))) pieces.set(`${row.source_id}:${row.seq}`, row);
          } else {
            const lines = sql.slice(sql.indexOf('\n') + 1).trim().split('\n').filter(Boolean);
            if (isPieces) {
              const records = lines.map((line) => JSON.parse(line) as DemoClickHousePiece);
              for (const row of take(records)) pieces.set(`${row.source_id}:${row.seq}`, row);
            } else {
              const records = lines.map((line) => JSON.parse(line) as DemoClickHouseRow);
              if (records.some((r) => r.request_pieces?.some(Array.isArray))) { res.writeHead(400).end('Cannot parse input: expected \'{\''); return; }
              addRows(take(records));
            }
          }
        }
        if (behavior.disconnect || sql.startsWith('INSERT') && behavior.insertDisconnect) { res.destroy(); return; }
        res.statusCode = sql.startsWith('INSERT') ? behavior.insertStatus : behavior.status;
        if (sql.startsWith('INSERT') && behavior.insertExceptionCode) res.setHeader('X-ClickHouse-Exception-Code', behavior.insertExceptionCode);
        const reply = sql.startsWith('INSERT') ? behavior.insertBody : behavior.body;
        if (res.statusCode !== 200 || reply || sql.startsWith('INSERT') && behavior.insertExceptionCode) { res.end(reply); return; }
        if (sql === 'SELECT 1 FORMAT TabSeparated') res.end('1\n');
        else if (sql.startsWith('DESCRIBE')) res.end(JSON.stringify({ data: behavior.schema ? Object.entries(isPieces ? CLICKHOUSE_PIECE_COLUMNS : CLICKHOUSE_COLUMNS).filter(([name]) => behavior.schemaVersion > 1 || name !== 'record_key').map(([name, type]) => ({ name, type, default_type: '' })) : [] }));
        else if (sql.startsWith('SELECT engine_full')) res.end(JSON.stringify({ data: [{ engine_full: behavior.engine, sorting_key: isPieces && behavior.sorting.replaceAll(' ', '') === 'source_id,at,seq' ? 'source_id,thread_id,seq' : behavior.sorting, partition_key: behavior.partition }] }));
        else if (sql.startsWith('CREATE TABLE') || sql.startsWith('ALTER TABLE') || sql.startsWith('INSERT')) res.end('');
        else {
          const output = selectCaptures(sql, params, rows, pieces) ?? selectActivity(sql, params, facts);
          if (output === undefined) res.writeHead(400).end('Unsupported demo query');
          else res.end(output);
        }
      };
      const delay = sql.startsWith('INSERT') ? behavior.insertDelayMs || behavior.delayMs : behavior.delayMs;
      if (delay) { const timer = setTimeout(respond, delay); res.on('close', () => clearTimeout(timer)); }
      else respond();
    })().catch(() => { res.writeHead(500).end('Demo query failed'); });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Demo listener unavailable');
  return { endpoint: `http://127.0.0.1:${address.port}`, requests, rows, pieces, behavior, events, addRows,
    close: () => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close((err) => err ? reject(err) : resolve()); }),
  };
}
