import type { ArchiveDetail } from '@shared/archive';
import type { Db } from './activityDb';
import { readBody } from './archivePieces';
import { readFullWireBody, readWireMessages, type WireDetail } from './archiveStreams';
import { readArchiveMeta, writeArchiveMeta } from './archiveMeta';
import { readOutcome, readWebSocketOutcome } from './requestOutcome';
import { TEST_ROUTES } from './thinkingTestCodec';

/** Captures the backfill cursor scans per prune pass (spaced by PRUNE_INTERVAL_MS); bodies about to be dropped are read beyond it. */
const OUTCOME_BACKFILL_PAGE = 100;
/** V2 reruns the backfill once: V1 skipped WebSocket, partial WebSocket and >8 MB captures. */
const OUTCOME_BACKFILL_DONE = 'outcomeBackfillV2Done', OUTCOME_BACKFILL_CURSOR = 'outcomeBackfillV2Cursor';
const OUTCOME_ELIGIBLE = "(state='complete' OR (state='partial' AND json_extract(detail,'$.format')='websocket'))";
/** Open sockets: finished turns are read only when their bodies are about to be cleared; rescanning per turn would grow with the socket. */
const OPEN_SOCKET = "(state='pending' AND json_extract(detail,'$.format')='websocket')";

export function writeOutcome(db: Db, traceId: string, eligible = OUTCOME_ELIGIBLE): void {
  const row = db.prepare(`SELECT path,detail FROM archive_entries WHERE trace_id=? AND ${eligible}`).get(traceId) as { path: string; detail: string } | undefined;
  if (!row || !TEST_ROUTES.includes(row.path)) return;
  let outcome: ReturnType<typeof readOutcome> = null;
  const stopReasons = new Map<string, string | null>();
  try {
    const detail = JSON.parse(row.detail) as WireDetail | Pick<ArchiveDetail, 'format'>;
    const wire = 'wire' in detail && detail.wire === 2 ? detail : null;
    if (detail.format === 'websocket') {
      const messages = wire ? readWireMessages(db, wire.entryId)
        : readBody(db, row.detail).frames.map(({ direction, payload }) => ({ direction, text: payload }));
      for (const { direction, text } of messages) {
        if (direction !== 'response') continue;
        const terminal = readWebSocketOutcome(text);
        if (terminal) stopReasons.set(terminal.responseId, terminal.stopReason);
      }
    } else {
      const { request, response } = wire ? readFullWireBody(db, wire) : readBody(db, row.detail);
      outcome = readOutcome(row.path, request, response);
    }
  } catch { return; }
  if (outcome) db.prepare("UPDATE requests SET event=json_set(event,'$.outcome',json(?)) WHERE json_extract(event,'$.traceId')=? AND failed=0").run(JSON.stringify(outcome), traceId);
  if (stopReasons.size) {
    const requests = db.prepare("SELECT id,json_extract(event,'$.upstreamId') AS upstreamId FROM requests WHERE json_extract(event,'$.traceId')=?")
      .all(traceId) as { id: number; upstreamId: string | null }[];
    const update = db.prepare("UPDATE requests SET event=json_set(event,'$.outcome',json(?)) WHERE id=?");
    for (const { id, upstreamId } of requests) {
      if (upstreamId === null) continue;
      const stopReason = stopReasons.get(upstreamId);
      if (stopReason !== undefined) update.run(JSON.stringify({ stopReason, toolErrors: null, interrupted: null }), id);
    }
  }
}
export function readOutcomesBeforeDrop(db: Db, where: 'thread_id=?' | 'id=?' | '1', ...args: string[]): void {
  if (readArchiveMeta(db, OUTCOME_BACKFILL_DONE, false)) return;
  const rows = db.prepare(`SELECT trace_id FROM archive_entries WHERE ${where} AND ${OUTCOME_ELIGIBLE} AND bytes>0 AND rowid>?`)
    .all(...args, readArchiveMeta(db, OUTCOME_BACKFILL_CURSOR, 0)) as { trace_id: string }[];
  for (const row of rows) writeOutcome(db, row.trace_id);
}

export function backfillArchiveOutcomes(db: Db): void {
  if (!readArchiveMeta(db, OUTCOME_BACKFILL_DONE, false)) {
    const cursor = readArchiveMeta(db, OUTCOME_BACKFILL_CURSOR, 0);
    const rows = db.prepare(`SELECT rowid,trace_id FROM archive_entries WHERE ${OUTCOME_ELIGIBLE} AND bytes>0 AND rowid>? ORDER BY rowid LIMIT ?`)
      .all(cursor, OUTCOME_BACKFILL_PAGE) as { rowid: number; trace_id: string }[];
    for (const row of rows) writeOutcome(db, row.trace_id);
    const last = rows.at(-1);
    if (last) writeArchiveMeta(db, OUTCOME_BACKFILL_CURSOR, last.rowid);
    if (rows.length < OUTCOME_BACKFILL_PAGE) writeArchiveMeta(db, OUTCOME_BACKFILL_DONE, true);
  }
}

export function writeOpenSocketOutcomes(db: Db): void {
  for (const r of db.prepare(`SELECT trace_id FROM archive_entries WHERE ${OPEN_SOCKET}`).all() as { trace_id: string }[]) writeOutcome(db, r.trace_id, OPEN_SOCKET);
}
