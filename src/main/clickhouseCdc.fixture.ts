import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { CAPTURE_CHUNK_BYTES, DEFAULT_ARCHIVE_POLICY, type CapturePage, type CaptureRecord } from '@shared/archive';
import { startDemoClickHouse } from '../../scripts/demo/clickhouse.mts';
import { openActivityDb, type Db } from './activityDb';
import { ArchiveStore } from './archiveStore';
import { ClickHouseStore } from './clickhouseStore';
import { ClickHouseUploader } from './clickhouseUploader';

const dirs: string[] = [], dbs: Db[] = [], servers: Awaited<ReturnType<typeof startDemoClickHouse>>[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const db of dbs.splice(0)) if (db.open) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-cdc-'));
  dirs.push(dir);
  const db = openActivityDb(path.join(dir, 'activity.db'), randomBytes(32).toString('hex'));
  dbs.push(db);
  let exporter: ClickHouseStore;
  const archive = new ArchiveStore(db, {
    append: (f) => exporter.append(f),
    rawWireEnabled: () => exporter.rawWireEnabled(),
    cdcWireEnabled: () => exporter.cdcWireEnabled(),
    cdcExportMode: () => exporter.cdcExportMode(),
  });
  exporter = new ClickHouseStore(db, archive);
  archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  return { db, archive, exporter };
}

function wireStream(
  id: string,
  traceId: string,
  startSeq: number,
  request: Buffer,
  response: Buffer,
  options: { messages?: number; emptyFrame?: boolean } = {},
): CaptureRecord[] {
  const startedAt = new Date().toISOString();
  const base: CaptureRecord = {
    id, traceId, epoch: 'cdc-epoch', sequence: startSeq, startedAt, method: 'POST', path: '/v1/messages', status: 200,
    state: 'pending', reason: 'capture-open', request: '', response: '', requestType: 'application/json', responseType: 'text/event-stream',
    requestEncoding: '', responseEncoding: '', format: options.messages ? 'websocket' : 'http',
    requestBytes: 0, responseBytes: 0, frameCount: 0, requestSha256: '', responseSha256: '',
  };
  const out: CaptureRecord[] = [{ ...base, event: 'start' }];
  const counts = { request: 0, response: 0 };
  let frame = 0;
  for (const [direction, payload] of [['request', request], ['response', response]] as const) {
    const isWs = Boolean(options.messages);
    const messages = isWs && direction === 'response' ? options.messages! : 1;
    const step = isWs && direction === 'response' ? Math.floor(response.length / messages) : payload.length;
    for (let m = 0; m < messages; m++) {
      if (isWs) frame++;
      const body = isWs && direction === 'response'
        ? (options.emptyFrame && m === 1 ? Buffer.alloc(0) : payload.subarray(m * step, m === messages - 1 ? payload.length : (m + 1) * step))
        : payload;
      for (let offset = 0; offset < body.length || (offset === 0 && isWs); offset += CAPTURE_CHUNK_BYTES) {
        const bytes = body.subarray(offset, offset + CAPTURE_CHUNK_BYTES);
        const at = counts[direction];
        counts[direction] += bytes.length;
        out.push({
          ...base, event: 'data', sequence: startSeq + out.length, requestBytes: counts.request, responseBytes: counts.response, frameCount: frame,
          chunk: { direction, offset: at, data: bytes.toString('base64'), frame, type: isWs ? 'binary' : '', at: isWs ? startedAt : '', end: Boolean(isWs && offset + bytes.length === body.length) },
        });
      }
    }
  }
  const actualResponse = options.messages && options.emptyFrame
    ? Buffer.concat(out.filter((r) => r.event === 'data' && r.chunk?.direction === 'response').map((r) => Buffer.from(r.chunk!.data, 'base64')))
    : response;
  out.push({
    ...base, event: 'end', state: 'complete', reason: 'finalized', sequence: startSeq + out.length,
    requestBytes: request.length, responseBytes: actualResponse.length, frameCount: frame,
    requestSha256: createHash('sha256').update(request).digest('hex'),
    responseSha256: createHash('sha256').update(actualResponse).digest('hex'),
  });
  return out;
}

function* capturePages(records: CaptureRecord[]): IterableIterator<CapturePage> {
  const recordsPerPage = 4;
  for (let i = 0; i < records.length; i += recordsPerPage) {
    yield { version: 2, epoch: records[i]!.epoch, dropped: 0, records: records.slice(i, i + recordsPerPage) };
  }
}

function ingest(archive: ArchiveStore, records: CaptureRecord[]): void {
  for (const page of capturePages(records)) archive.ingest(page);
}

function makeUploader(exporter: ClickHouseStore) {
  return new ClickHouseUploader({
    status: async () => exporter.status(),
    prepare: async () => structuredClone(exporter.prepare()),
    acknowledge: async (t, d) => exporter.acknowledge(t, d),
    fail: async (t, n, e) => exporter.fail(t, n, e),
  }, () => undefined);
}

export { servers, setup, wireStream, capturePages, ingest, makeUploader };
