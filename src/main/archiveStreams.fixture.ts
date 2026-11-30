import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { CAPTURE_CHUNK_BYTES, DEFAULT_ARCHIVE_POLICY, type CaptureRecord } from '@shared/archive';
import { openActivityDb, type Db } from './activityDb';
import { ArchiveStore } from './archiveStore';
import { ClickHouseStore } from './clickhouseStore';

const dirs: string[] = [], dbs: Db[] = [];
afterEach(() => { for (const db of dbs.splice(0)) if (db.open) db.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-wire-')); dirs.push(dir);
  const key = randomBytes(32).toString('hex'), file = path.join(dir, 'activity.db'), db = openActivityDb(file, key); dbs.push(db);
  const { archive, exporter } = connect(db);
  archive.setPolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  return { db, archive, exporter, file, key };
}
function connect(db: Db) {
  let exporter: ClickHouseStore;
  const archive = new ArchiveStore(db, { append: (f) => exporter.append(f), rawWireEnabled: () => exporter.rawWireEnabled(), cdcWireEnabled: () => exporter.cdcWireEnabled(), cdcExportMode: () => exporter.cdcExportMode() });
  exporter = new ClickHouseStore(db, archive);
  return { archive, exporter };
}
type WirePayload = [direction: 'request' | 'response', body: Buffer];
function stream(request: Buffer, response: Buffer, options: { messages?: number | WirePayload[]; encoding?: string } = {}): CaptureRecord[] {
  const base: CaptureRecord = { id: 'capture-wire', traceId: 'trace-wire-complete', epoch: 'wire-epoch', sequence: 1, startedAt: new Date().toISOString(), method: 'POST', path: '/v1/responses', status: 200, state: 'pending', reason: 'capture-open', request: '', response: '', requestType: 'application/json', responseType: 'text/event-stream', requestEncoding: options.encoding ?? '', responseEncoding: '', format: options.messages ? 'websocket' : 'http', requestBytes: 0, responseBytes: 0, frameCount: 0, requestSha256: '', responseSha256: '' };
  const out: CaptureRecord[] = [{ ...base, event: 'start' }];
  const counts = { request: 0, response: 0 }; let frame = 0;
  const { messages } = options;
  const size = response.length / (typeof messages === 'number' ? messages : 1);
  const payloads: WirePayload[] = Array.isArray(messages) ? messages : [
    ['request', request],
    ...Array.from({ length: messages ?? 1 }, (_, i): WirePayload => ['response', response.subarray(i * size, (i + 1) * size)]),
  ];
  for (const [direction, body] of payloads) {
    if (messages) frame++;
    for (let offset = 0; offset < body.length || offset === 0 && messages; offset += CAPTURE_CHUNK_BYTES) {
      const bytes = body.subarray(offset, offset + CAPTURE_CHUNK_BYTES), at = counts[direction]; counts[direction] += bytes.length;
      out.push({ ...base, event: 'data', sequence: out.length + 1, requestBytes: counts.request, responseBytes: counts.response, frameCount: frame, chunk: { direction, offset: at, data: bytes.toString('base64'), frame, type: Array.isArray(messages) ? 'text' : messages ? 'binary' : '', at: messages ? base.startedAt : '', end: Boolean(messages && offset + bytes.length === body.length) } });
    }
  }
  out.push({ ...base, event: 'end', state: 'complete', reason: 'finalized', sequence: out.length + 1, requestBytes: request.length, responseBytes: response.length, frameCount: frame, requestSha256: createHash('sha256').update(request).digest('hex'), responseSha256: createHash('sha256').update(response).digest('hex') });
  return out;
}
function ingest(archive: ArchiveStore, records: CaptureRecord[]): void {
  for (let i = 0; i < records.length; i += 4) archive.ingest({ version: 2, epoch: records[i]!.epoch, dropped: 0, records: records.slice(i, i + 4) });
}

export { dbs, setup, connect, stream, ingest };
