import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import type { ArchiveMigrationState } from '@shared/ipc';
import type { Db } from './activityDb';
import type { ArchiveDetail } from '@shared/archive';
import { archiveSearchText } from '@shared/archiveContent';
import { readWireBody, type WireDetail } from './archiveStreams';
import { CLICKHOUSE_WIRE_VERSION } from './clickhouseWire';
import { connectionStatements } from './connectionStatements';
import { requestVacuum } from './freelistVacuum';
export type Range = [number, number, number];
export type Body = Pick<ArchiveDetail, 'requestCut' | 'responseCut' | 'request' | 'response' | 'frames' | 'requestType' | 'responseType' | 'requestEncoding' | 'responseEncoding' | 'format' | 'requestDecoded' | 'responseDecoded'>;
export type PieceDetail = Omit<Body, 'request' | 'response' | 'frames'> & { thread: string; request: Range[]; response: Range[]; frames: Range[] };
const MIGRATION_BATCH = 8;
const EMPTY_BYTES = Buffer.alloc(0);
const PIECE_ZSTD_LEVEL = 9;
const PIECE_ZSTD_OPTIONS = { params: { [constants.ZSTD_c_compressionLevel]: PIECE_ZSTD_LEVEL } };
// A reused span should outweigh its range metadata and the lost zstd context.
const MIN_REUSED_BYTES = 1024;
// Match enough bytes to avoid anchoring on short JSON delimiters.
const REUSE_ANCHOR_BYTES = 32;
// Bound full-buffer searches while keeping probe spacing under 8 KiB across ~100 KiB revisions.
const MAX_REUSE_PROBES = 16;
export const PIECE_SCHEMA = `
CREATE TABLE IF NOT EXISTS archive_threads(id TEXT PRIMARY KEY,first_at TEXT NOT NULL,last_at TEXT NOT NULL,over_budget INTEGER NOT NULL DEFAULT 0,stored_bytes INTEGER NOT NULL DEFAULT 0,logical_bytes INTEGER NOT NULL DEFAULT 0,base TEXT,dict TEXT,clickhouse_wire_version INTEGER NOT NULL DEFAULT ${CLICKHOUSE_WIRE_VERSION});
CREATE INDEX IF NOT EXISTS archive_threads_last_at ON archive_threads(last_at,id);
CREATE INDEX IF NOT EXISTS archive_threads_over_budget ON archive_threads(id) WHERE over_budget=1;
CREATE TABLE IF NOT EXISTS archive_pieces(id INTEGER PRIMARY KEY AUTOINCREMENT,thread_id TEXT,bytes BLOB NOT NULL,sent INTEGER NOT NULL DEFAULT 0,dict TEXT,sent_raw INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS archive_piece_thread ON archive_pieces(thread_id);
CREATE TABLE IF NOT EXISTS archive_pins(piece_id INTEGER NOT NULL,case_id TEXT NOT NULL,PRIMARY KEY(piece_id,case_id));
CREATE TABLE IF NOT EXISTS archive_search_keys(id INTEGER PRIMARY KEY AUTOINCREMENT,entry_id TEXT UNIQUE NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS archive_search USING fts5(text,content='',contentless_delete=1);
`;
const pieceStatements = connectionStatements({ select: 'SELECT bytes,dict FROM archive_pieces WHERE id=?' });
const threadStatements = connectionStatements({
  refresh: 'UPDATE archive_threads SET stored_bytes=(SELECT coalesce(sum(length(bytes)),0) FROM archive_pieces WHERE thread_id=?)+(SELECT coalesce(sum(stored_bytes),0) FROM archive_entries WHERE thread_id=?),logical_bytes=(SELECT coalesce(sum(bytes),0) FROM archive_entries WHERE thread_id=?) WHERE id=?',
});
const bodyStatements = connectionStatements({
  entry: 'SELECT at,session_id,model,thread_id FROM archive_entries WHERE id=?',
  upsertThread: 'INSERT INTO archive_threads(id,first_at,last_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET last_at=max(last_at,excluded.last_at)',
  insertPiece: 'INSERT INTO archive_pieces(thread_id,bytes,dict) VALUES(?,?,?)',
  threadBase: 'SELECT base,dict FROM archive_threads WHERE id=?',
  saveDetail: 'UPDATE archive_entries SET detail=?,stored_bytes=?,thread_id=? WHERE id=?',
  saveBase: 'UPDATE archive_threads SET base=?,dict=? WHERE id=?',
  insertSearchKey: 'INSERT OR IGNORE INTO archive_search_keys(entry_id) VALUES(?)',
  linkSearchKey: 'UPDATE archive_entries SET search_key=(SELECT id FROM archive_search_keys WHERE entry_id=?) WHERE id=?',
  searchKey: 'SELECT search_key FROM archive_entries WHERE id=?',
  deleteSearch: 'DELETE FROM archive_search WHERE rowid=?',
  insertSearch: 'INSERT INTO archive_search(rowid,text) VALUES(?,?)',
});

type PieceRow = { bytes: Buffer; dict: number[] };
function readPiece(db: Db, id: number): PieceRow {
  const row = pieceStatements(db).select.get(id) as { bytes: Buffer; dict: string | null } | undefined;
  if (!row) throw new Error('Archive piece unavailable');
  const dict: number[] = row.dict === null ? [] : JSON.parse(row.dict);
  if (dict.some((dependency) => !(dependency < id))) throw new Error('Archive piece unavailable');
  return { bytes: row.bytes, dict };
}
function dependencyRows(db: Db, ids: Iterable<number>, cache: Map<number, Buffer>): Map<number, PieceRow> {
  const rows = new Map<number, PieceRow>(), pending = [...ids];
  while (pending.length) {
    const id = pending.pop()!;
    if (cache.has(id) || rows.has(id)) continue;
    const row = readPiece(db, id);
    rows.set(id, row);
    pending.push(...row.dict);
  }
  return rows;
}
export function pieceBytes(db: Db, id: number, cache?: Map<number, Buffer>): Buffer {
  const cached = cache?.get(id);
  if (cached) return cached;
  const piece = readPiece(db, id);
  if (!piece.dict.length) {
    const bytes = zstdDecompressSync(piece.bytes);
    cache?.set(id, bytes);
    return bytes;
  }

  const decoded = cache ?? new Map<number, Buffer>();
  const rows = dependencyRows(db, piece.dict, decoded);
  rows.set(id, piece);
  for (const key of [...rows.keys()].sort((a, b) => a - b)) {
    const row = rows.get(key)!;
    if (!row.dict.length) {
      decoded.set(key, zstdDecompressSync(row.bytes));
      continue;
    }
    const dictionary = row.dict.length === 1 ? decoded.get(row.dict[0]!)! : Buffer.concat(row.dict.map((dependency) => decoded.get(dependency)!));
    const options: NonNullable<Parameters<typeof zstdDecompressSync>[1]> & { dictionary: Buffer } = { dictionary };
    decoded.set(key, zstdDecompressSync(row.bytes, options));
  }
  return decoded.get(id)!;
}
export function pieceClosure(db: Db, ids: Iterable<number>): number[] {
  return [...dependencyRows(db, ids, new Map()).keys()];
}
function rangeBytes(db: Db, ranges: Range[], cache: Map<number, Buffer>): Buffer {
  const read = ([id, offset, length]: Range) => {
    const bytes = pieceBytes(db, id, cache);
    if (offset < 0 || length < 0 || offset + length > bytes.length) throw new Error('Archive range unavailable');
    if (offset === 0 && length === bytes.length) return bytes;
    return bytes.subarray(offset, offset + length);
  };
  if (ranges.length === 0) return EMPTY_BYTES;
  if (ranges.length === 1) return read(ranges[0]!);
  return Buffer.concat(ranges.map(read));
}
export function rebuild(db: Db, refs: PieceDetail, requestOnly = false, cache: Map<number, Buffer> = new Map()): Body {
  const { thread: _thread, ...metadata } = refs;
  return {
    ...metadata,
    request: rangeBytes(db, refs.request, cache).toString(),
    response: requestOnly ? '' : rangeBytes(db, refs.response, cache).toString(),
    frames: requestOnly ? [] : JSON.parse(rangeBytes(db, refs.frames, cache).toString()),
  };
}
export function readBody(db: Db, text: string, cache: Map<number, Buffer> = new Map()): Body {
  const value = JSON.parse(text);
  if (value.wire === 2) return readWireBody(db, (value as WireDetail).entryId, value);
  return Array.isArray(value.request) ? rebuild(db, value, false, cache) : value;
}
/** `readBody`'s metadata for a legacy (non-wire) detail, without reading pieces: rebuild drops only `thread` and the bodies. */
export function readLegacyBodyMetadata(text: string): Omit<Body, 'request' | 'response' | 'frames'> {
  const value = JSON.parse(text) as Body & { thread?: string; wire?: number };
  if (value.wire === 2) throw new Error('Wire capture metadata comes from its stream');
  const { request: _request, response: _response, frames: _frames, thread: _thread, ...metadata } = value;
  return metadata;
}
export function sliceRanges(ranges: Range[], start: number, length: number): Range[] {
  const out: Range[] = [];
  for (const [id, offset, size] of ranges) {
    const take = Math.min(size - start, length);
    if (take > 0) { out.push([id, offset + start, take]); length -= take; }
    start = Math.max(0, start - size);
    if (!length) break;
  }
  return out;
}
function merge(ranges: Range[]): Range[] {
  const out: Range[] = [];
  for (const r of ranges) {
    const last = out.at(-1);
    if (last && last[0] === r[0] && last[1] + last[2] === r[1]) last[2] += r[2]; else out.push([...r]);
  }
  return out;
}
function reusableSpan(value: Buffer, prior: Buffer) {
  if (Math.min(value.length, prior.length) < MIN_REUSED_BYTES) return;
  let best: { start: number; priorStart: number; length: number } | undefined;
  const last = prior.length - REUSE_ANCHOR_BYTES;
  // Center probes in equal buckets across the changed span so neither the front nor interior has a blind spot.
  const count = Math.min(MAX_REUSE_PROBES, Math.max(1, Math.ceil(prior.length / MIN_REUSED_BYTES)));
  for (let i = 0; i < count; i++) {
    const anchor = Math.floor(((i + 0.5) * last) / count);
    if (best && anchor >= best.priorStart && anchor + REUSE_ANCHOR_BYTES <= best.priorStart + best.length) continue;
    const match = value.indexOf(prior.subarray(anchor, anchor + REUSE_ANCHOR_BYTES));
    if (match < 0) continue;
    let before = 0, after = REUSE_ANCHOR_BYTES;
    while (before < Math.min(anchor, match) && prior[anchor - before - 1] === value[match - before - 1]) before++;
    while (after < Math.min(prior.length - anchor, value.length - match) && prior[anchor + after] === value[match + after]) after++;
    while (before > 0 && (value[match - before]! & 0xc0) === 0x80) before--;
    while (after > 0 && match + after < value.length && (value[match + after]! & 0xc0) === 0x80) after--;
    const length = before + after;
    if (length >= MIN_REUSED_BYTES && length > (best?.length ?? 0)) {
      best = { start: match - before, priorStart: anchor - before, length };
    }
  }
  return best;
}
export function storeBody(db: Db, id: string, body: Body, bases?: Map<string, { detail: string; request: Buffer }>): PieceDetail {
  const statements = bodyStatements(db);
  const e = statements.entry.get(id) as { at: string; session_id: string | null; model: string; thread_id: string | null };
  const thread = e.thread_id ?? JSON.stringify(e.session_id ? [e.session_id, e.model] : [id]);
  statements.upsertThread.run(thread, e.at, e.at);
  const cache = new Map<number, Buffer>(), created: number[] = [];
  let dict: number[] = [], dictionary: Buffer | undefined;
  const put = (bytes: Buffer, useDictionary = false): Range[] => {
    if (!bytes.length) return [];
    const dictBytes = useDictionary ? dictionary : undefined;
    const options = dictBytes ? { ...PIECE_ZSTD_OPTIONS, dictionary: dictBytes } : PIECE_ZSTD_OPTIONS;
    const piece = Number(statements.insertPiece.run(thread, zstdCompressSync(bytes, options), dictBytes ? JSON.stringify(dict) : null).lastInsertRowid);
    created.push(piece);
    return [[piece, 0, bytes.length]];
  };
  const request = Buffer.from(body.request), response = Buffer.from(body.response), frames = Buffer.from(JSON.stringify(body.frames));
  let base: { refs: PieceDetail; request: Buffer; response?: Buffer; frames?: Buffer } | undefined;
  try {
    const row = statements.threadBase.get(thread) as { base: string | null; dict: string | null };
    try {
      dict = row.dict ? JSON.parse(row.dict) : [];
      if (dict.length) dictionary = Buffer.concat(dict.map((piece) => pieceBytes(db, piece, cache)));
    } catch { dict = []; }
    if (row.base) {
      const refs = JSON.parse(row.base) as PieceDetail;
      const cached = bases?.get(thread);
      const previous = cached?.detail === row.base ? cached.request : rangeBytes(db, refs.request, cache);
      base = body.format === 'websocket'
        ? { refs, request: previous, response: rangeBytes(db, refs.response, cache), frames: rangeBytes(db, refs.frames, cache) }
        : { refs, request: previous };
    }
  } catch { /* Use a full copy when prior ranges are unreadable. */ }
  const diff = (value: Buffer, prior: Buffer, ranges: Range[], useDictionary = false) => {
    let prefix = 0, suffix = 0;
    while (prefix < Math.min(value.length, prior.length) && value[prefix] === prior[prefix]) prefix++;
    while (prefix && prefix < value.length && (value[prefix]! & 0xc0) === 0x80) prefix--;
    while (suffix < Math.min(value.length, prior.length) - prefix && value[value.length - suffix - 1] === prior[prior.length - suffix - 1]) suffix++;
    while (suffix && (value[value.length - suffix]! & 0xc0) === 0x80) suffix--;
    const middle = value.subarray(prefix, value.length - suffix);
    const reused = useDictionary ? reusableSpan(middle, prior.subarray(prefix, prior.length - suffix)) : undefined;
    let middleRefs: Range[];
    if (reused) {
      const changed = put(Buffer.concat([middle.subarray(0, reused.start), middle.subarray(reused.start + reused.length)]), useDictionary);
      middleRefs = [
        ...sliceRanges(changed, 0, reused.start),
        ...sliceRanges(ranges, prefix + reused.priorStart, reused.length),
        ...sliceRanges(changed, reused.start, middle.length - reused.start - reused.length),
      ];
    } else {
      middleRefs = put(middle, useDictionary);
    }
    return { middle, refs: merge([...sliceRanges(ranges, 0, prefix), ...middleRefs, ...sliceRanges(ranges, prior.length - suffix, suffix)]) };
  };
  const requestDiff = diff(request, base?.request ?? EMPTY_BYTES, base?.refs.request ?? [], base !== undefined);
  const responseRefs = body.format === 'websocket' ? diff(response, base?.response ?? EMPTY_BYTES, base?.refs.response ?? []).refs : put(response);
  const framesDiff = diff(frames, base?.frames ?? EMPTY_BYTES, base?.refs.frames ?? []);
  const { request: _request, response: _response, frames: _frames, ...metadata } = body;
  let refs: PieceDetail = { ...metadata, thread, request: requestDiff.refs, response: responseRefs, frames: framesDiff.refs };
  const matches = (candidate: PieceDetail) =>
    rangeBytes(db, candidate.request, cache).toString() === body.request &&
    rangeBytes(db, candidate.response, cache).toString() === body.response &&
    rangeBytes(db, candidate.frames, cache).equals(frames);
  let indexRequest = requestDiff.middle;
  let valid = false;
  try { valid = matches(refs); } catch { /* Full-copy fallback is verified below. */ }
  if (!valid) {
    indexRequest = request;
    const full = put(Buffer.concat([response, frames]));
    refs = { ...refs, request: put(request), response: sliceRanges(full, 0, response.length), frames: sliceRanges(full, response.length, frames.length) };
    if (!matches(refs)) throw new Error('Archive rebuild check failed');
    db.exec(`INSERT INTO archive_meta VALUES('diffFallbacks','1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`);
  }
  const detail = JSON.stringify(refs);
  statements.saveDetail.run(detail, Buffer.byteLength(detail), thread, id);
  statements.saveBase.run(detail, JSON.stringify(created), thread);
  refreshThread(db, thread);
  statements.insertSearchKey.run(id);
  statements.linkSearchKey.run(id, id);
  const key = (statements.searchKey.get(id) as { search_key: number }).search_key;
  statements.deleteSearch.run(key);
  const decoded = indexRequest.toString().replace(/\\(?:u[\da-fA-F]{4}|[nrt"\\/bf])/g, (s) => JSON.parse(`"${s}"`));
  statements.insertSearch.run(key, archiveSearchText(decoded, body.response, body.frames));
  bases?.clear();
  bases?.set(thread, { detail, request });
  return refs;
}
export function refreshThread(db: Db, thread: string): void {
  threadStatements(db).refresh.run(thread, thread, thread, thread);
}
/** Adds the piece columns and index to pre-piece archive tables. Runs at database open, so every connection sees them. */
export function upgradePieceColumns(db: Db): void {
  for (const [table, extension] of [['archive_pieces', ['sent_raw', 'INTEGER NOT NULL DEFAULT 0']], ['archive_threads', ['clickhouse_wire_version', `INTEGER NOT NULL DEFAULT ${CLICKHOUSE_WIRE_VERSION}`]]] as const) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    for (const [name, type] of [['dict', 'TEXT'], extension]) if (!columns.some((c) => c.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  const columns = db.prepare('PRAGMA table_info(archive_entries)').all() as { name: string }[];
  for (const [name, type] of [['thread_id', 'TEXT'], ['stored_bytes', 'INTEGER NOT NULL DEFAULT 0'], ['search_key', 'INTEGER']] as const) if (!columns.some((c) => c.name === name)) db.exec(`ALTER TABLE archive_entries ADD COLUMN ${name} ${type}`);
  db.exec('CREATE INDEX IF NOT EXISTS archive_entry_thread ON archive_entries(thread_id)');
}
/** Moves pre-piece bodies into pieces; the schema is already installed at open. */
export function migratePieces(db: Db, progress?: (state: ArchiveMigrationState) => void): void {
  if (db.prepare("SELECT 1 FROM archive_meta WHERE key='piecesMigrated'").get()) return;
  const savedCursor = db.prepare("SELECT value FROM archive_meta WHERE key='pieceCursor'").get() as { value: string } | undefined;
  const [startAt, startId] = savedCursor ? JSON.parse(savedCursor.value) : ['', ''];
  const { total } = db.prepare('SELECT count(*) AS total FROM archive_entries WHERE (at,id)>(?,?) AND bytes>0 AND thread_id IS NULL').get(startAt, startId) as { total: number };
  let done = 0;
  if (total) progress?.({ state: 'migrating', done, total });
  const bases = new Map<string, { detail: string; request: Buffer }>();
  for (;;) {
    const cursor = db.prepare("SELECT value FROM archive_meta WHERE key='pieceCursor'").get() as { value: string } | undefined;
    const [at, id] = cursor ? JSON.parse(cursor.value) : ['', ''];
    const rows = db.prepare('SELECT id,at,detail FROM archive_entries WHERE (at,id)>(?,?) AND bytes>0 AND thread_id IS NULL ORDER BY at,id LIMIT ?').all(at, id, MIGRATION_BATCH) as { id: string; at: string; detail: string }[];
    if (!rows.length) break;
    db.transaction(() => {
      for (const r of rows) storeBody(db, r.id, JSON.parse(r.detail), bases);
      const last = rows.at(-1)!;
      db.prepare("INSERT OR REPLACE INTO archive_meta VALUES('pieceCursor',?)").run(JSON.stringify([last.at, last.id]));
    })();
    done += rows.length;
    progress?.({ state: 'migrating', done, total });
  }
  db.exec("DROP TABLE IF EXISTS archive_fts; INSERT OR REPLACE INTO archive_meta VALUES('piecesMigrated','true')");
  void requestVacuum(db);
  if (total) progress?.({ state: 'idle', done: total, total });
}
export const collectPieces = (db: Db): void => {
  const { changes } = db.prepare('DELETE FROM archive_pieces WHERE (thread_id IS NULL OR thread_id NOT IN (SELECT id FROM archive_threads)) AND id NOT IN (SELECT piece_id FROM archive_pins)').run();
  if (changes > 0) void requestVacuum(db);
};
export const storedBytes = (db: Db): number => (db.prepare('SELECT coalesce(sum(stored_bytes),0) AS n FROM archive_threads').get() as { n: number }).n;
/** A thread still receiving a capture; uses the tiny `archive_entries_pending` partial index once instead of probing per thread. */
const OPEN_CAPTURE = "archive_threads.id IN (SELECT thread_id FROM archive_entries WHERE state='pending' AND thread_id IS NOT NULL)";
/** Bytes the body budget governs. Open captures are excluded: they can't be evicted, so counting them would evict every finished body. */
export const budgetedBytes = (db: Db): number => (db.prepare(`SELECT coalesce(sum(stored_bytes),0) AS n FROM archive_threads WHERE NOT (${OPEN_CAPTURE})`).get() as { n: number }).n;
/** Active captures and unacknowledged exports own their pieces until finalization or delivery. */
export const EVICTABLE_THREAD = `NOT EXISTS(SELECT 1 FROM clickhouse_outbox q WHERE q.thread_id=archive_threads.id AND q.content IS NOT NULL) AND NOT (${OPEN_CAPTURE}) AND NOT EXISTS(SELECT 1 FROM clickhouse_export WHERE backfill_cursor IS NOT NULL AND json_extract(config,'$.includeBodies')=1)`;
const expireStatements = connectionStatements({
  evictable: `SELECT 1 FROM archive_threads WHERE id=? AND ${EVICTABLE_THREAD}`,
  deleteWire: 'DELETE FROM archive_wire WHERE entry_id IN (SELECT id FROM archive_entries WHERE thread_id=?)',
  deleteSearch: 'DELETE FROM archive_search WHERE rowid IN (SELECT search_key FROM archive_entries WHERE thread_id=? AND search_key IS NOT NULL)',
  expireEntries: "UPDATE archive_entries SET state='expired',reason='retention-or-byte-budget',bytes=0,stored_bytes=0,detail='{}',thread_id=NULL WHERE thread_id=?",
  expiredOutbox: 'SELECT seq,length(CAST(content AS BLOB)) AS content_bytes FROM clickhouse_outbox WHERE thread_id=? AND content IS NOT NULL',
  expireOutboxRow: 'UPDATE clickhouse_outbox SET bytes=bytes-length(CAST(content AS BLOB)),content=NULL,expired=1 WHERE seq=?',
  subtractQueued: 'UPDATE clickhouse_export SET queued_bytes=queued_bytes-?',
  addExpired: 'UPDATE clickhouse_export SET content_expired=content_expired+?',
  deletePieces: 'DELETE FROM archive_pieces WHERE thread_id=? AND id NOT IN (SELECT piece_id FROM archive_pins)',
  detachPieces: 'UPDATE archive_pieces SET thread_id=NULL WHERE thread_id=?',
  deleteThread: 'DELETE FROM archive_threads WHERE id=?',
});
export function expireThread(db: Db, thread: string): boolean {
  const s = expireStatements(db);
  if (!s.evictable.get(thread)) return false;
  s.deleteWire.run(thread);
  s.deleteSearch.run(thread);
  s.expireEntries.run(thread);
  const expired = s.expiredOutbox.all(thread) as { seq: number; content_bytes: number }[];
  if (expired.length) {
    for (const r of expired) s.expireOutboxRow.run(r.seq);
    s.subtractQueued.run(expired.reduce((n, r) => n + r.content_bytes, 0));
    s.addExpired.run(expired.length);
  }
  s.deletePieces.run(thread);
  s.detachPieces.run(thread);
  s.deleteThread.run(thread);
  return true;
}

