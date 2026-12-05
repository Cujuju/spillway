import { hash } from 'node:crypto';
import { constants, zstdCompressSync } from 'node:zlib';
import type { Db } from './activityDb';
import { pieceBytes } from './archivePieces';
import type { ArchiveFactSink } from './archiveStore';
import { CLICKHOUSE_CDC_WIRE, CLICKHOUSE_CDC_WIRE_VERSION, cdcWireContent, type CdcFrameBoundary } from './clickhouseWire';
import { connectionStatements } from './connectionStatements';

// Normalized FastCDC: 2 KiB min, 8 KiB normal (13/11-bit masks), 64 KiB max.
export const CDC_MIN_BYTES = 2 * 1024;
export const CDC_AVG_BYTES = 8 * 1024;
export const CDC_MAX_BYTES = 64 * 1024;
const CDC_MASK_S = (1 << 13) - 1;
const CDC_MASK_L = (1 << 11) - 1;
// Keep CDC compression at fast zstd level 3 so synchronous ingest finalization stays low-latency.
const CDC_ZSTD_LEVEL = 3;
const CDC_ZSTD_OPTIONS = { params: { [constants.ZSTD_c_compressionLevel]: CDC_ZSTD_LEVEL } };

function compressCdcChunk(bytes: Buffer): Buffer {
  return zstdCompressSync(bytes, CDC_ZSTD_OPTIONS);
}
// Keep each capture-chunk fact well under CLICKHOUSE_BATCH_BYTES (8 MiB).
export const CDC_MAX_REFS_PER_FACT = 2_048;
export const CDC_MAX_FRAMES_PER_FACT = 2_048;

const GEAR = new Uint32Array(256);
{
  let s = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    GEAR[i] = s >>> 0;
  }
}

export const CDC_SCHEMA = `
CREATE TABLE IF NOT EXISTS clickhouse_cdc_chunks(
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 hash BLOB NOT NULL UNIQUE,
 size INTEGER NOT NULL,
 first_at TEXT NOT NULL,
 bytes BLOB,
 sent INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS clickhouse_cdc_chunks_unsent ON clickhouse_cdc_chunks(sent) WHERE sent=0;
`;

// Step sizes between writer yields: 500-row delete + 256-page vacuum steps measured 379 ms p95 on a synthetic 1M-row table.
export const CDC_PRUNE_SLICE_ROWS = 500;
const CDC_VACUUM_SLICE_PAGES = 256;
// At most ~16k refs per pin step at CDC_MAX_REFS_PER_FACT refs per row.
const CDC_PIN_PAGE_ROWS = 8;
const pruneStatements = connectionStatements({
  maxSeq: 'SELECT coalesce(max(seq), 0) AS seq FROM clickhouse_outbox',
  pinEnd: `SELECT max(seq) AS seq FROM (
    SELECT seq FROM clickhouse_outbox WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?)`,
  refs: `SELECT json_extract(ref.value, '$[0]') AS id
    FROM clickhouse_outbox q CROSS JOIN json_each(q.content, '$.chunks') ref
    WHERE q.seq > ? AND q.seq <= ? AND q.content IS NOT NULL AND q.kind='capture-chunk'
      AND json_extract(q.content, '$.wire')=${CLICKHOUSE_CDC_WIRE_VERSION}
      AND json_type(ref.value, '$[0]')='integer'`,
  maxId: 'SELECT coalesce(max(id), 0) AS id FROM clickhouse_cdc_chunks',
  candidates: 'SELECT id FROM clickhouse_cdc_chunks WHERE id > ? AND id <= ? AND sent=1 AND first_at < ? ORDER BY id',
  remove: 'DELETE FROM clickhouse_cdc_chunks WHERE id IN (SELECT value FROM json_each(?))',
});

export function* pruneSentCdcChunks(db: Db, cutoff: string): Generator<void> {
  const { maxSeq, pinEnd, refs, maxId, candidates, remove } = pruneStatements(db);
  const outboxEnd = () => (maxSeq.get() as { seq: number }).seq;
  const pinned = new Set<number>();
  let pinnedThrough = 0;
  // AUTOINCREMENT gives new facts higher seqs, and queued content can only be cleared.
  const pinPage = (end: number) => {
    const { seq } = pinEnd.get(pinnedThrough, end, CDC_PIN_PAGE_ROWS) as { seq: number | null };
    if (seq !== null) {
      for (const { id } of refs.iterate(pinnedThrough, seq) as Iterable<{ id: number }>) pinned.add(id);
    }
    pinnedThrough = seq ?? end;
  };
  const initialEnd = outboxEnd();
  while (pinnedThrough < initialEnd) {
    pinPage(initialEnd);
    yield;
  }

  const vacuum = `incremental_vacuum(${CDC_VACUUM_SLICE_PAGES})`;
  const { id: lastId } = maxId.get() as { id: number };
  let cursor = 0;
  while (cursor < lastId) {
    const endSeq = outboxEnd();
    pinnedThrough = Math.min(pinnedThrough, endSeq);
    if (pinnedThrough < endSeq) {
      pinPage(endSeq);
      yield;
      continue;
    }
    const endId = Math.min(lastId, cursor + CDC_PRUNE_SLICE_ROWS);
    const slice = candidates.all(cursor, endId, cutoff) as { id: number }[];
    cursor = endId;
    const ids = slice.filter(({ id }) => !pinned.has(id)).map(({ id }) => id);
    if (ids.length) remove.run(JSON.stringify(ids));
    db.pragma(vacuum);
    yield;
  }

  for (;;) {
    const pagesBefore = Number(db.pragma('freelist_count', { simple: true }));
    if (pagesBefore === 0) return;
    db.pragma(vacuum);
    const pagesAfter = Number(db.pragma('freelist_count', { simple: true }));
    if (pagesAfter === 0 || pagesAfter >= pagesBefore) return;
    yield;
  }
}

/** Streaming FastCDC chunker; holds at most CDC_MAX_BYTES regardless of body size. */
export class FastCdcChunker {
  private readonly buf = Buffer.allocUnsafe(CDC_MAX_BYTES);
  private len = 0;
  private hash = 0;

  /** Consume borrowed chunks before reusing the input buffer. */
  constructor(private readonly options: { borrowInput?: boolean } = {}) {}

  push(data: Buffer, onChunk: (chunk: Buffer) => void): void {
    let start = 0;
    while (start < data.length) {
      const buffered = this.len;
      let end = start + Math.min(Math.max(0, CDC_MIN_BYTES - buffered), data.length - start);
      let length = buffered + end - start;
      let hash = this.hash;
      let cut = false;
      while (end < data.length && length < CDC_MAX_BYTES) {
        hash = ((hash << 1) + GEAR[data[end++]!]!) >>> 0;
        length++;
        const mask = length < CDC_AVG_BYTES ? CDC_MASK_S : CDC_MASK_L;
        if ((hash & mask) === 0) {
          cut = true;
          break;
        }
      }
      if (cut || length === CDC_MAX_BYTES) {
        this.len = 0;
        this.hash = 0;
        if (buffered === 0) {
          const chunk = data.subarray(start, end);
          onChunk(this.options.borrowInput ? chunk : Buffer.from(chunk));
        } else {
          const chunk = Buffer.allocUnsafe(length);
          this.buf.copy(chunk, 0, 0, buffered);
          data.copy(chunk, buffered, start, end);
          onChunk(chunk);
        }
      } else {
        data.copy(this.buf, buffered, start, end);
        this.len = length;
        this.hash = hash;
      }
      start = end;
    }
  }

  finish(onChunk: (chunk: Buffer) => void): void {
    if (this.len > 0) {
      onChunk(Buffer.from(this.buf.subarray(0, this.len)));
      this.len = 0;
      this.hash = 0;
    }
  }
}

export function chunkBytes(data: Buffer): Buffer[] {
  const out: Buffer[] = [];
  const chunker = new FastCdcChunker();
  chunker.push(data, (chunk) => out.push(chunk));
  chunker.finish((chunk) => out.push(chunk));
  return out;
}

const chunkStatements = connectionStatements({
  select: 'SELECT id,sent,bytes IS NOT NULL AS hasBytes FROM clickhouse_cdc_chunks WHERE hash=?',
  restore: 'UPDATE clickhouse_cdc_chunks SET bytes=? WHERE id=?',
  insert: 'INSERT INTO clickhouse_cdc_chunks(hash,size,first_at,bytes,sent) VALUES(?,?,?,?,0)',
});
const captureStatements = connectionStatements({
  detail: 'SELECT detail FROM archive_entries WHERE id=?',
  wire: 'SELECT piece_id,offset,frame_index,frame_type,frame_at,frame_end FROM archive_wire WHERE entry_id=? AND direction=? ORDER BY sequence',
});

/** Deduplicates a raw CDC chunk by SHA-256; stores compressed bytes only until acknowledged. */
export function internCdcChunk(db: Db, rawBytes: Buffer, at: string): [number, number] {
  const statements = chunkStatements(db);
  const digest = hash('sha256', rawBytes, 'buffer');
  const existing = statements.select.get(digest) as { id: number; sent: number; hasBytes: number } | undefined;
  if (existing) {
    if (!existing.sent && !existing.hasBytes) {
      statements.restore.run(compressCdcChunk(rawBytes), existing.id);
    }
    return [existing.id, rawBytes.length];
  }
  const compressed = compressCdcChunk(rawBytes);
  const id = Number(statements.insert.run(digest, rawBytes.length, at, compressed).lastInsertRowid);
  return [id, rawBytes.length];
}

type WireChunkRow = {
  piece_id: number | null;
  offset: number;
  frame_index: number;
  frame_type: 'text' | 'binary';
  frame_at: string;
  frame_end: number;
};

export interface CdcCaptureMeta {
  entryId: string;
  traceId: string;
  captureId: string;
  epoch: string;
  startedAt: string;
  thread: string;
}

/** Emits coalesced, FastCDC-deduplicated v5 capture-chunk facts for a wire entry. */
export function emitCdcCaptureChunks(db: Db, meta: CdcCaptureMeta, sink?: ArchiveFactSink): number {
  if (!sink) return 0;
  const mode = sink.cdcExportMode?.() ?? 'bodies';
  if (mode === 'off') return 0;
  const statements = captureStatements(db);
  const includeBodies = mode === 'bodies';
  const totals = includeBodies
    ? null
    : JSON.parse((statements.detail.get(meta.entryId) as { detail: string }).detail) as { requestBytes?: number; responseBytes?: number };
  let seq = 0;
  for (const direction of ['request', 'response'] as const) {
    const rows = statements.wire.all(meta.entryId, direction) as WireChunkRow[];
    if (!rows.length) continue;

    const frames: CdcFrameBoundary[] = [];
    const openFrames = new Map<number, CdcFrameBoundary>();
    const chunks: [number, number][] = [];
    const chunker = includeBodies ? new FastCdcChunker({ borrowInput: true }) : null;
    const onChunk = (chunk: Buffer) => { chunks.push(internCdcChunk(db, chunk, meta.startedAt)); };
    let totalBytes = 0;
    const dirTotalBytes = totals ? (direction === 'request' ? totals.requestBytes ?? 0 : totals.responseBytes ?? 0) : 0;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const data = includeBodies && row.piece_id !== null ? pieceBytes(db, row.piece_id) : null;
      const len = includeBodies
        ? data?.length ?? 0
        : (i + 1 < rows.length ? rows[i + 1]!.offset : dirTotalBytes) - row.offset;
      if (row.frame_index) {
        let frame = openFrames.get(row.frame_index);
        if (!frame) {
          frame = { frame: row.frame_index, type: row.frame_type, at: row.frame_at, offset: row.offset, length: 0, end: false };
          openFrames.set(row.frame_index, frame);
          frames.push(frame);
        }
        frame.length += len;
        if (row.frame_end) frame.end = true;
      }
      if (len) {
        totalBytes += len;
        if (data) chunker?.push(data, onChunk);
      }
    }
    chunker?.finish(onChunk);

    // Emit bounded facts for both body-included and metadata-only/empty-frame streams.
    let chunkPos = 0, byteOffset = 0, framePos = 0;
    const emitFact = (rawBytes: number, offset: number, sliceFrames: CdcFrameBoundary[], slice: [number, number][] | null) => {
      seq++;
      sink.append({
        kind: 'capture-chunk', traceId: meta.traceId, at: meta.startedAt, captureState: 'pending',
        record: {
          captureId: meta.captureId, epoch: meta.epoch, sequence: seq, representation: CLICKHOUSE_CDC_WIRE,
          direction, offset, rawBytes, ...(sliceFrames.length ? { frames: sliceFrames } : {}),
        },
        content: slice === null ? null : cdcWireContent(meta.thread, slice),
      });
    };
    if (!includeBodies || !chunks.length) {
      const firstFrames = frames.slice(0, CDC_MAX_FRAMES_PER_FACT);
      framePos = firstFrames.length;
      emitFact(includeBodies ? 0 : totalBytes, 0, firstFrames, includeBodies ? [] : null);
    } else {
      while (chunkPos < chunks.length) {
        const slice = chunks.slice(chunkPos, chunkPos + CDC_MAX_REFS_PER_FACT);
        const sliceBytes = slice.reduce((n, [, len]) => n + len, 0);
        const sliceEnd = byteOffset + sliceBytes;
        const isLast = chunkPos + slice.length >= chunks.length;
        const sliceFrames: CdcFrameBoundary[] = [];
        while (framePos < frames.length && (isLast || frames[framePos]!.offset < sliceEnd) && sliceFrames.length < CDC_MAX_FRAMES_PER_FACT) {
          sliceFrames.push(frames[framePos++]!);
        }
        emitFact(sliceBytes, byteOffset, sliceFrames, slice);
        chunkPos += slice.length;
        byteOffset = sliceEnd;
      }
    }
    while (framePos < frames.length) {
      const sliceFrames = frames.slice(framePos, framePos + CDC_MAX_FRAMES_PER_FACT);
      emitFact(0, includeBodies ? byteOffset : totalBytes, sliceFrames, includeBodies ? [] : null);
      framePos += sliceFrames.length;
    }
  }
  return seq;
}
