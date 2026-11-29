import type { ArchiveMigrationState } from '@shared/ipc';
import { durableTransaction, type Db } from './activityDb';
import { ARCHIVE_PAGE_SIZE, CAPTURE_BODY_LIMIT, normalizeArchivePolicy, type ArchiveDetail, type ArchiveEntry, type ArchivePage, type ArchivePolicy, type ArchiveQuery, type ArchiveStatus, type CapturePage, type CaptureCut } from '@shared/archive';
import { sessionKind, type ActivityEvent } from '@shared/types';
import { EVICTABLE_THREAD, PIECE_SCHEMA, migratePieces, storeBody, readBody, expireThread, storedBytes, refreshThread } from './archivePieces';
import { WIRE_SCHEMA, ingestWire, readFullWireBody, readWireMessages, wireThread, type WireDetail } from './archiveStreams';
import { emitCdcCaptureChunks } from './clickhouseCdc';
import { CLICKHOUSE_CDC_WIRE_VERSION } from './clickhouseWire';
import { normalizeTransport } from '@shared/activityTransport';
import { readOutcome, readWebSocketOutcome } from './requestOutcome';
import { TEST_ROUTES } from './thinkingTestCodec';

export const ARCHIVE_SCHEMA = `
CREATE TABLE IF NOT EXISTS archive_entries (
 id TEXT PRIMARY KEY, trace_id TEXT NOT NULL UNIQUE, at TEXT NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL,
 session_id TEXT, model TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT '', client TEXT,
 capture_id TEXT, capture_epoch TEXT, capture_sequence INTEGER, method TEXT NOT NULL DEFAULT '', path TEXT NOT NULL DEFAULT '', status INTEGER NOT NULL DEFAULT 0,
 bytes INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS archive_time ON archive_entries(at, id);
CREATE INDEX IF NOT EXISTS archive_session ON archive_entries(session_id, at, id);
CREATE INDEX IF NOT EXISTS archive_expiry ON archive_entries(at, id) WHERE bytes > 0;
CREATE INDEX IF NOT EXISTS archive_entries_pending ON archive_entries(at, id) WHERE state='pending';
CREATE TABLE IF NOT EXISTS archive_attempts (identity TEXT PRIMARY KEY, trace_id TEXT NOT NULL, detail TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS archive_attempt_trace ON archive_attempts(trace_id);

CREATE TABLE IF NOT EXISTS archive_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
` + PIECE_SCHEMA + WIRE_SCHEMA;
export interface ArchiveFactSink { append(fact: ArchiveFact): void; rawWireEnabled?(): boolean; cdcWireEnabled?(): boolean; cdcExportMode?(): 'off' | 'metadata' | 'bodies' }
export type ArchiveFact = { kind: 'attempt' | 'capture' | 'finalized' | 'snapshot' | 'capture-start' | 'capture-chunk' | 'capture-end'; traceId: string; at: string; captureState: string; record: object; content: object | null };
type Row = { id: string; trace_id: string; at: string; state: ArchiveEntry['state']; reason: string; session_id: string | null; model: string; provider: string; client: string | null; capture_id: string | null; capture_epoch: string | null; capture_sequence: number | null; method: string; path: string; status: number; bytes: number; detail: string };
const ENTRY_COLUMNS = 'id,trace_id,at,state,reason,session_id,model,provider,client,capture_id,capture_epoch,capture_sequence,method,path,status,bytes';
const entry = (r: Row): ArchiveEntry => ({ schemaVersion: 1, captureEpoch: r.capture_epoch, captureSequence: r.capture_sequence, id: r.id, traceId: r.trace_id, at: r.at, state: r.state, reason: r.reason, sessionId: r.session_id, model: r.model, provider: r.provider, client: r.client, captureId: r.capture_id, method: r.method, path: r.path, status: r.status, bytes: r.bytes });
const validDate = (s: unknown): s is string => typeof s === 'string' && Number.isFinite(Date.parse(s));
const TRACE = /^[a-zA-Z0-9_-]{8,128}$/;
const MAX_METADATA = 20_000;
/** Minimum interval between automatic retention/eviction passes during normal polling and ingest. */
const PRUNE_INTERVAL_MS = 60_000;
/** Captures the backfill cursor scans per prune pass (spaced by PRUNE_INTERVAL_MS); bodies about to be dropped are read beyond it. */
const OUTCOME_BACKFILL_PAGE = 100;
/** V2 reruns the backfill once: V1 skipped WebSocket, partial WebSocket and >8 MB captures. */
const OUTCOME_BACKFILL_DONE = 'outcomeBackfillV2Done', OUTCOME_BACKFILL_CURSOR = 'outcomeBackfillV2Cursor';
const OUTCOME_ELIGIBLE = "(state='complete' OR (state='partial' AND json_extract(detail,'$.format')='websocket'))";
/** Open sockets: finished turns are read only when their bodies are about to be cleared; rescanning per turn would grow with the socket. */
const OPEN_SOCKET = "(state='pending' AND json_extract(detail,'$.format')='websocket')";
/** Grace window before an unobserved pending trace is settled as missing once caught up. */
const CAPTURE_PENDING_TIMEOUT_MS = 10 * 60_000;
/** Proxy spool page size (CapturePageRecords in CLIProxyAPI); a full v2 page means more backlog awaits. */
const CAPTURE_PAGE_LIMIT = 4;
/** Proxy error returned when the capture journal could not be read (request_capture_journal.go). */
const CAPTURE_READ_FAILED = 'Capture journal read failed';
/** Longest search text; longer input is cut. */
const SEARCH_MAX_CHARS = 256;
/** Entries (`archive_entries`) whose recorded text has every whitespace-separated keyword, literally; null for blank text. */
export function archiveTextMatch(text: unknown): { sql: string; args: [string] } | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const terms = text.slice(0, SEARCH_MAX_CHARS).trim().split(/\s+/).map((t) => `"${t.replaceAll('"', '""')}"`).join(' AND ');
  return { sql: 'search_key IN (SELECT rowid FROM archive_search WHERE archive_search MATCH ?)', args: [terms] };
}
export const validCaptureCut = (cut: unknown, body: string): cut is CaptureCut | null | undefined => {
  if (cut === undefined || cut === null) return true;
  if (!cut || typeof cut !== 'object' || Array.isArray(cut)) return false;
  const c = cut as CaptureCut, bytes = Buffer.from(body);
  return Number.isSafeInteger(c.offset) && c.offset >= 0 && c.offset <= bytes.length
    && (c.offset === bytes.length || (bytes[c.offset]! & 0xc0) !== 0x80)
    && (c.omitted === null || Number.isSafeInteger(c.omitted) && c.omitted >= 0);
};
const EMPTY_DETAIL = { request: '', response: '', requestType: '', responseType: '', requestEncoding: '', responseEncoding: '', format: 'http', requestDecoded: false, responseDecoded: false, frames: [] };

/** Sole owner is the Activity worker. Body data and FTS live inside the keyed database. */
export class ArchiveStore {
  private policy: ArchivePolicy;
  private lastPruned = 0;
  /** True while v2 capture pages are full (backlog draining); pauses wall-clock missing-capture timeouts. */
  private draining = false;
  constructor(private db: Db, private sink?: ArchiveFactSink, progress?: (state: ArchiveMigrationState) => void) {
    migratePieces(this.db, progress);
    this.policy = normalizeArchivePolicy(this.read('policy', {}));
    this.settle('archive-reopened-before-finalization');
    this.prune(Date.now(), true);
  }
  private settle(reason: string, before?: string): void {
    this.db.transaction(() => {
      const state = before ? "'missing'" : "CASE WHEN bytes>0 THEN 'partial' ELSE 'missing' END";
      const rows = this.db.prepare(`UPDATE archive_entries SET state=${state},reason=? WHERE state='pending' AND coalesce(json_extract(detail,'$.wire'),0)<>2 ${before ? "AND reason <> 'websocket-open' AND at < ?" : ''} RETURNING trace_id,at,state`).all(reason, ...before ? [before] : []) as { trace_id: string; at: string; state: string }[];
      for (const r of rows) this.sink?.append({ kind: 'finalized', traceId: r.trace_id, at: r.at, captureState: r.state, record: { state: r.state, reason }, content: null });
    })();
  }
  private read<T>(key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM archive_meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as T : fallback;
  }
  private write(key: string, value: unknown): void { this.db.prepare('INSERT INTO archive_meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)); }
  setPolicy(raw: ArchivePolicy): ArchiveStatus {
    return durableTransaction(this.db, () => {
      if (this.policy.maxBytes !== normalizeArchivePolicy(raw).maxBytes) this.db.exec("UPDATE archive_threads SET over_budget=0");
      this.policy = normalizeArchivePolicy(raw);
      this.write('policy', this.policy);
      if (!this.policy.captureBodies) this.settle('capture-disabled');
      this.prune(Date.now(), true);
      return this.status();
    });
  }
  observe(e: ActivityEvent): void {
    if (e.source !== 'proxy' || !e.traceId || !TRACE.test(e.traceId)) return;
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO archive_entries(id,trace_id,at,state,reason,session_id,model,provider,client) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(trace_id) DO UPDATE SET session_id=coalesce(excluded.session_id,session_id),model=excluded.model,provider=excluded.provider,client=coalesce(excluded.client,client)`)
        .run(`trace:${e.traceId}`, e.traceId, e.at, this.policy.captureBodies ? 'pending' : 'missing', this.policy.captureBodies ? 'awaiting-finalization' : 'metadata-only', e.sessionId, e.model, e.provider, e.client);
      const identity = JSON.stringify([e.requestId, e.at, e.authIndex]);
      const text = (v: unknown) => typeof v === 'string' && v ? v.slice(0, 512) : null;
      const measured = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
      const provenance = { source: 'proxy', model: text(e.model), effectiveModel: text(e.effectiveModel), reasoningEffort: text(e.reasoningEffort),
        provider: text(e.provider), client: text(e.client), sessionId: text(e.sessionId), parentSessionId: text(e.parentSessionId), sessionKind: sessionKind(e.sessionKind),
        failed: typeof e.failed === 'boolean' ? e.failed : null, statusCode: measured(e.statusCode), latencyMs: measured(e.latencyMs), ttftMs: measured(e.ttftMs), ...normalizeTransport(e) };
      const attempt = { requestId: e.requestId, selectionId: e.selectionId, at: e.at, provenance };
      const inserted = this.db.prepare('INSERT OR IGNORE INTO archive_attempts SELECT ?,?,? WHERE (SELECT count(*) FROM archive_attempts WHERE trace_id=?) < 200').run(identity, e.traceId, JSON.stringify(attempt), e.traceId);
      if (inserted.changes) this.sink?.append({ kind: 'attempt', traceId: e.traceId!, at: e.at, captureState: '', record: { ...attempt, sessionId: e.sessionId, model: e.model, provider: e.provider, client: e.client }, content: null });
      this.writeOutcome(e.traceId!);
    })();
  }
  private writeOutcome(traceId: string, eligible = OUTCOME_ELIGIBLE): void {
    const row = this.db.prepare(`SELECT path,detail FROM archive_entries WHERE trace_id=? AND ${eligible}`).get(traceId) as Pick<Row, 'path' | 'detail'> | undefined;
    if (!row || !TEST_ROUTES.includes(row.path)) return;
    let outcome: ReturnType<typeof readOutcome> = null;
    const stopReasons = new Map<string, string | null>();
    try {
      const detail = JSON.parse(row.detail) as WireDetail | Pick<ArchiveDetail, 'format'>;
      const wire = 'wire' in detail && detail.wire === 2 ? detail : null;
      if (detail.format === 'websocket') {
        const messages = wire ? readWireMessages(this.db, wire.entryId)
          : readBody(this.db, row.detail).frames.map(({ direction, payload }) => ({ direction, text: payload }));
        for (const { direction, text } of messages) {
          if (direction !== 'response') continue;
          const terminal = readWebSocketOutcome(text);
          if (terminal) stopReasons.set(terminal.responseId, terminal.stopReason);
        }
      } else {
        const { request, response } = wire ? readFullWireBody(this.db, wire) : readBody(this.db, row.detail);
        outcome = readOutcome(row.path, request, response);
      }
    } catch { return; }
    if (outcome) this.db.prepare("UPDATE requests SET event=json_set(event,'$.outcome',json(?)) WHERE json_extract(event,'$.traceId')=? AND failed=0").run(JSON.stringify(outcome), traceId);
    if (stopReasons.size) {
      const requests = this.db.prepare("SELECT id,json_extract(event,'$.upstreamId') AS upstreamId FROM requests WHERE json_extract(event,'$.traceId')=?")
        .all(traceId) as { id: number; upstreamId: string | null }[];
      const update = this.db.prepare("UPDATE requests SET event=json_set(event,'$.outcome',json(?)) WHERE id=?");
      for (const { id, upstreamId } of requests) {
        if (upstreamId === null) continue;
        const stopReason = stopReasons.get(upstreamId);
        if (stopReason !== undefined) update.run(JSON.stringify({ stopReason, toolErrors: null, interrupted: null }), id);
      }
    }
  }
  private readBeforeDrop(where: 'thread_id=?' | 'id=?' | '1', ...args: string[]): void {
    if (this.read(OUTCOME_BACKFILL_DONE, false)) return;
    const rows = this.db.prepare(`SELECT trace_id FROM archive_entries WHERE ${where} AND ${OUTCOME_ELIGIBLE} AND bytes>0 AND rowid>?`)
      .all(...args, this.read(OUTCOME_BACKFILL_CURSOR, 0)) as { trace_id: string }[];
    for (const row of rows) this.writeOutcome(row.trace_id);
  }
  ingest(page: CapturePage): void {
    this.ingestBatch([page]);
  }
  ingestBatch(pages: CapturePage[]): void {
    if (!pages.length) return;
    let durable = false;
    const validPages: CapturePage[] = [];
    for (const page of pages) {
      if (page?.version === 2 && this.read('proxyClearPending', false)) throw new Error('Capture journal deletion is pending');
      if (!this.policy.captureBodies && page?.version !== 2) continue;
      if (![1, 2].includes(page?.version) || typeof page.epoch !== 'string' || page.epoch.length > 128 || !Array.isArray(page.records) || page.records.length > CAPTURE_PAGE_LIMIT) throw new Error('Invalid capture page');
      if (page.version === 2) durable = true;
      validPages.push(page);
    }
    if (!validPages.length) return;
    const commit = (work: () => void) => durable ? durableTransaction(this.db, work) : this.db.transaction(work)();
    commit(() => {
      for (const page of validPages) {
        const previous = this.read<string | null>('epoch', null);
        let sequence = previous === page.epoch ? this.read('sequence', 0) : 0;
        if (previous && previous !== page.epoch) {
          this.write('dropBaseline', 0);
          this.write('restarts', this.read('restarts', 0) + 1);
          this.settle('proxy-restarted-before-capture');
          const orphaned = this.db.prepare("UPDATE archive_entries SET state='partial',reason='capture-journal-reset' WHERE state='pending' AND json_extract(detail,'$.wire')=2 AND capture_epoch<>? RETURNING id,trace_id,at,capture_id,capture_epoch,thread_id").all(page.epoch) as { id: string; trace_id: string; at: string; capture_id: string | null; capture_epoch: string | null; thread_id: string | null }[];
          for (const r of orphaned) {
            const version = r.thread_id ? (this.db.prepare('SELECT clickhouse_wire_version AS v FROM archive_threads WHERE id=?').get(r.thread_id) as { v: number } | undefined)?.v : undefined;
            if (version === CLICKHOUSE_CDC_WIRE_VERSION && r.capture_id && r.capture_epoch) {
              emitCdcCaptureChunks(this.db, { entryId: r.id, traceId: r.trace_id, captureId: r.capture_id, epoch: r.capture_epoch, startedAt: r.at, thread: r.thread_id ?? wireThread(r.capture_epoch, r.capture_id) }, this.sink);
            }
            this.sink?.append({ kind: 'finalized', traceId: r.trace_id, at: r.at, captureState: 'partial', record: { state: 'partial', reason: 'capture-journal-reset' }, content: null });
            this.writeOutcome(r.trace_id);
          }
        }
        for (const r of page.records) {
          if (!r || !Number.isSafeInteger(r.sequence) || r.sequence < 1) throw new Error('Invalid capture cursor');
          if (r.sequence <= sequence) continue;
          if (page.version === 2) {
            if (r.epoch !== page.epoch || r.sequence !== sequence + 1) throw new Error('Capture journal sequence gap');
            ingestWire(this.db, r, this.sink);
            if (r.event === 'end') this.writeOutcome(r.traceId);
            sequence = r.sequence; continue;
          }
          if (r.sequence !== sequence + 1) this.write('gaps', this.read('gaps', 0) + r.sequence - sequence - 1);
          sequence = r.sequence;
          const valid = typeof r.traceId === 'string' && TRACE.test(r.traceId) && typeof r.id === 'string' && r.id.length <= 128 && validDate(r.startedAt) && r.epoch === page.epoch && ['complete', 'partial', 'missing', 'pending'].includes(r.state)
            && (['request', 'response'] as const).every((key) => typeof r[key] === 'string' && Buffer.byteLength(r[key]) <= CAPTURE_BODY_LIMIT * 4)
            && validCaptureCut(r.requestCut, r.request) && validCaptureCut(r.responseCut, r.response)
            && (['method', 'path', 'reason', 'requestType', 'responseType', 'requestEncoding', 'responseEncoding'] as const).every((key) => typeof r[key] === 'string' && Buffer.byteLength(r[key]) <= 8192)
            && (r.frames === undefined || Array.isArray(r.frames) && r.frames.length <= 128 && r.frames.every((f) => f && Number.isSafeInteger(f.index) && ['request', 'response'].includes(f.direction) && ['text', 'binary'].includes(f.type) && validDate(f.at) && typeof f.truncated === 'boolean' && typeof f.payload === 'string' && Buffer.byteLength(f.payload) <= CAPTURE_BODY_LIMIT * 3) && r.frames.every((f) => validCaptureCut(f.cut, f.payload) && (f.cut === undefined || f.truncated)) && (['request', 'response'] as const).every((direction) => r.frames!.filter((f) => f.direction === direction).reduce((n, f) => n + Buffer.byteLength(f.payload), 0) <= CAPTURE_BODY_LIMIT * 3));
          if (!valid) { this.write('rejected', this.read('rejected', 0) + 1); continue; }
          // Absent cuts stay absent, so an older proxy's records read as legacy (start-only) captures.
          const captured = { requestCut: r.requestCut, responseCut: r.responseCut, request: r.request, response: r.response, requestType: r.requestType, responseType: r.responseType, requestEncoding: r.requestEncoding, responseEncoding: r.responseEncoding, format: r.format === 'websocket' ? 'websocket' as const : 'http' as const, requestDecoded: r.requestDecoded === true, responseDecoded: r.responseDecoded === true, frames: r.frames ?? [] };
          const detail = JSON.stringify(captured);
          const { request, response, frames, ...metadata } = captured;

          const id = `trace:${r.traceId}`;
          this.db.prepare(`INSERT INTO archive_entries(id,trace_id,at,state,reason,capture_id,capture_epoch,capture_sequence,method,path,status,bytes,detail) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(trace_id) DO UPDATE SET state=excluded.state,reason=excluded.reason,capture_id=excluded.capture_id,capture_epoch=excluded.capture_epoch,capture_sequence=excluded.capture_sequence,method=excluded.method,path=excluded.path,status=excluded.status,bytes=excluded.bytes,detail=excluded.detail`)
            .run(id, r.traceId, r.startedAt, r.state, r.reason, r.id, r.epoch, r.sequence, r.method.slice(0, 16), r.path.slice(0, 2048), Number.isSafeInteger(r.status) ? r.status : 0, r.request || r.response || r.frames?.length ? Buffer.byteLength(detail) : 0, detail);
          let refs: object | null = null;
          if (request || response || frames.length) {
            const existing = this.db.prepare('SELECT thread_id,session_id,model FROM archive_entries WHERE id=?').get(id) as { thread_id: string | null; session_id: string | null; model: string };
            const thread = existing.thread_id ?? JSON.stringify(existing.session_id ? [existing.session_id, existing.model] : [id]);
            refs = storeBody(this.db, id, captured);
            while (refs && storedBytes(this.db) > this.policy.maxBytes) {
              const oldest = this.db.prepare(`SELECT id FROM archive_threads WHERE id<>? AND ${EVICTABLE_THREAD} ORDER BY last_at,id LIMIT 1`).get(thread) as { id: string } | undefined;
              if (!oldest) break;
              this.readBeforeDrop('thread_id=?', oldest.id);
              expireThread(this.db, oldest.id);
            }
          } else {
            this.db.prepare('UPDATE archive_entries SET stored_bytes=0 WHERE id=?').run(id);
            this.db.prepare('DELETE FROM archive_search WHERE rowid=(SELECT search_key FROM archive_entries WHERE id=?)').run(id);
          }
          if (!refs) {
            const owner = this.db.prepare('SELECT thread_id FROM archive_entries WHERE id=?').get(id) as { thread_id: string | null };
            if (owner.thread_id) refreshThread(this.db, owner.thread_id);
          }
          if (r.state === 'complete') this.writeOutcome(r.traceId);
          this.sink?.append({ kind: 'capture', traceId: r.traceId, at: r.startedAt, captureState: (this.db.prepare('SELECT state FROM archive_entries WHERE id=?').get(id) as { state: string }).state, record: { ...metadata, captureId: r.id, epoch: r.epoch, sequence: r.sequence, method: r.method, path: r.path, status: r.status, state: r.state, reason: r.reason, startedAt: r.startedAt, frameCount: frames.length }, content: refs });
        }
        this.write('epoch', page.epoch); this.write('sequence', sequence);
        const drops = Number.isSafeInteger(page.dropped) && page.dropped >= 0 ? page.dropped : 0;
        this.write('proxyDropped', drops); this.write('dropped', Math.max(0, drops - this.read('dropBaseline', 0)));
      }
      const last = validPages.at(-1)!;
      this.draining = last.version === 2 && (last.records.length === CAPTURE_PAGE_LIMIT || last.error === CAPTURE_READ_FAILED);
      this.prune(Date.now());
    });
  }
  prune(now = Date.now(), force = false): void {
    if (!force && now - this.lastPruned < PRUNE_INTERVAL_MS) return;
    const cutoff = new Date(now - this.policy.retentionDays * 86_400_000).toISOString();
    this.db.transaction(() => {
      if (!this.read(OUTCOME_BACKFILL_DONE, false)) {
        const cursor = this.read(OUTCOME_BACKFILL_CURSOR, 0);
        const rows = this.db.prepare(`SELECT rowid,trace_id FROM archive_entries WHERE ${OUTCOME_ELIGIBLE} AND bytes>0 AND rowid>? ORDER BY rowid LIMIT ?`)
          .all(cursor, OUTCOME_BACKFILL_PAGE) as { rowid: number; trace_id: string }[];
        for (const row of rows) this.writeOutcome(row.trace_id);
        const last = rows.at(-1);
        if (last) this.write(OUTCOME_BACKFILL_CURSOR, last.rowid);
        if (rows.length < OUTCOME_BACKFILL_PAGE) this.write(OUTCOME_BACKFILL_DONE, true);
      }
      for (const r of this.db.prepare(`SELECT id FROM archive_threads WHERE last_at < ? AND ${EVICTABLE_THREAD}`).all(cutoff) as { id: string }[]) {
        this.readBeforeDrop('thread_id=?', r.id);
        expireThread(this.db, r.id);
      }
      while (storedBytes(this.db) > this.policy.maxBytes) {
        const oldest = this.db.prepare(`SELECT id FROM archive_threads WHERE ${EVICTABLE_THREAD} AND id<>(SELECT id FROM archive_threads ORDER BY last_at DESC,id DESC LIMIT 1) ORDER BY last_at,id LIMIT 1`).get() as { id: string } | undefined;
        if (!oldest) break;
        this.readBeforeDrop('thread_id=?', oldest.id);
        expireThread(this.db, oldest.id);
      }
      if (!this.draining) this.settle('capture-unavailable-or-interrupted', new Date(now - CAPTURE_PENDING_TIMEOUT_MS).toISOString());
      const count = (this.db.prepare('SELECT count(*) AS n FROM archive_entries').get() as { n: number }).n;
      const obsolete = count > MAX_METADATA ? this.db.prepare("SELECT id,trace_id,thread_id,stored_bytes,bytes FROM archive_entries WHERE state<>'pending' AND NOT EXISTS(SELECT 1 FROM clickhouse_export WHERE backfill_cursor IS NOT NULL AND json_extract(config,'$.includeBodies')=1) AND NOT EXISTS(SELECT 1 FROM clickhouse_outbox q WHERE q.trace_id=archive_entries.trace_id AND q.content IS NOT NULL) ORDER BY at,id LIMIT ?").all(count - MAX_METADATA) as { id: string; trace_id: string; thread_id: string | null; stored_bytes: number; bytes: number }[] : [];
      for (const r of obsolete) {
        this.readBeforeDrop('id=?', r.id);
        this.db.prepare('UPDATE archive_threads SET stored_bytes=stored_bytes-?,logical_bytes=logical_bytes-? WHERE id=?').run(r.stored_bytes, r.bytes, r.thread_id);
        this.db.prepare('DELETE FROM archive_attempts WHERE trace_id=?').run(r.trace_id);
        this.db.prepare('DELETE FROM archive_search WHERE rowid=(SELECT search_key FROM archive_entries WHERE id=?)').run(r.id);
        this.db.prepare('DELETE FROM archive_entries WHERE id=?').run(r.id);
        this.db.prepare('DELETE FROM archive_wire WHERE entry_id=?').run(r.id);
        this.db.prepare('DELETE FROM archive_search_keys WHERE entry_id=?').run(r.id);
      }
    })();
    this.lastPruned = now;
  }
  query(q: ArchiveQuery = {}, prune = true): ArchivePage {
    if (prune) this.prune();
    const clauses: string[] = [], args: string[] = [];
    for (const [key, col] of [['sessionId', 'session_id'], ['model', 'model'], ['provider', 'provider'], ['client', 'client'], ['state', 'state']] as const) {
      if (typeof q[key] === 'string' && q[key]) { clauses.push(`${col}=?`); args.push(q[key]!.slice(0, 256)); }
    }
    for (const [key, op] of [['from', '>='], ['to', '<=']] as const) {
      if (validDate(q[key])) { clauses.push(`at ${op} ?`); args.push(new Date(q[key]!).toISOString()); }
    }
    if (typeof q.before === 'string' && q.before) {
      const cursor: unknown = JSON.parse(q.before.slice(0, 512));
      if (!Array.isArray(cursor) || cursor.length !== 2 || !validDate(cursor[0]) || typeof cursor[1] !== 'string' || cursor[1].length > 140) throw new Error('Invalid archive cursor');
      clauses.push('(at,id)<(?,?)'); args.push(cursor[0], cursor[1]);
    }
    const match = archiveTextMatch(q.text);
    if (match) { clauses.push(match.sql); args.push(...match.args); }
    const rows = this.db.prepare(`SELECT ${ENTRY_COLUMNS} FROM archive_entries ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY at DESC,id DESC LIMIT ?`).all(...args, ARCHIVE_PAGE_SIZE + 1) as Row[];
    return { entries: rows.slice(0, ARCHIVE_PAGE_SIZE).map(entry), more: rows.length > ARCHIVE_PAGE_SIZE };
  }
  /** Reads capture eligibility without reconstructing compressed body pieces. */
  captureMetadata(traceId: string): Pick<ArchiveDetail, 'state' | 'method' | 'path' | 'format' | 'bytes'> | null {
    this.prune();
    if (typeof traceId !== 'string' || !TRACE.test(traceId)) return null;
    return this.db.prepare("SELECT state,method,path,bytes,coalesce(json_extract(detail, '$.format'),'http') AS format FROM archive_entries WHERE trace_id=?").get(traceId) as ReturnType<ArchiveStore['captureMetadata']> ?? null;
  }
  detail(traceId: string): ArchiveDetail | null {
    this.prune();
    if (typeof traceId !== 'string' || !TRACE.test(traceId)) return null;
    const r = this.db.prepare('SELECT * FROM archive_entries WHERE trace_id=?').get(traceId) as Row | undefined;
    if (!r) return null;
    const attempts = (this.db.prepare("SELECT detail FROM archive_attempts WHERE trace_id=? ORDER BY json_extract(detail, '$.at'),identity LIMIT 200").all(traceId) as { detail: string }[]).map((a) => JSON.parse(a.detail) as ArchiveDetail['attempts'][number]);
    return { ...entry(r), ...EMPTY_DETAIL, ...readBody(this.db, r.detail), attempts };
  }
  status(): ArchiveStatus {
    const totals = this.db.prepare('SELECT count(*) AS entries, coalesce(sum(bytes),0) AS bytes, count(CASE WHEN bytes>0 THEN 1 END) AS bodies FROM archive_entries').get() as { entries: number; bytes: number; bodies: number };
    const threads = this.db.prepare('SELECT count(CASE WHEN base IS NOT NULL THEN 1 END) AS threads,coalesce(sum(over_budget),0) AS overBudgetThreads FROM archive_threads').get() as { threads: number; overBudgetThreads: number };
    return { clearPending: this.read('proxyClearPending', false), policy: this.policy, ...totals, ...threads, storedBytes: storedBytes(this.db), diffFallbacks: this.read('diffFallbacks', 0), epoch: this.read('epoch', null), sequence: this.read('sequence', 0), dropped: this.read('dropped', 0), gaps: this.read('gaps', 0), restarts: this.read('restarts', 0), rejected: this.read('rejected', 0) };
  }
  clearAcknowledged(): void { durableTransaction(this.db, () => this.write('proxyClearPending', false)); }
  clear(): void {
    durableTransaction(this.db, () => {
      this.readBeforeDrop('1');
      for (const r of this.db.prepare(`SELECT trace_id FROM archive_entries WHERE ${OPEN_SOCKET}`).all() as { trace_id: string }[]) this.writeOutcome(r.trace_id, OPEN_SOCKET);
      this.db.exec(ARCHIVE_CLEAR_SQL);
    });
    this.lastPruned = 0;
  }
}
export const ARCHIVE_CLEAR_SQL = `UPDATE clickhouse_export SET discarded=discarded+queued_rows,backfill_cursor=NULL; DELETE FROM clickhouse_outbox; DELETE FROM clickhouse_cdc_chunks WHERE sent=0;
DROP TABLE IF EXISTS archive_fts; DELETE FROM archive_search; DELETE FROM archive_search_keys; DELETE FROM archive_wire; DELETE FROM archive_entries; DELETE FROM archive_attempts; UPDATE archive_pieces SET thread_id=NULL; DELETE FROM archive_threads;
DELETE FROM archive_pieces WHERE id NOT IN (SELECT piece_id FROM archive_pins);
INSERT OR REPLACE INTO archive_meta VALUES ('dropBaseline', coalesce((SELECT value FROM archive_meta WHERE key='proxyDropped'),'0'));
INSERT OR REPLACE INTO archive_meta VALUES ('proxyClearPending','true');
DELETE FROM archive_meta WHERE key IN ('dropped','gaps','restarts','rejected','diffFallbacks');`;
