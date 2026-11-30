import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, vi } from 'vitest';
import { type CaptureRecord } from '@shared/archive';
import { DEFAULT_CLICKHOUSE_CONFIG } from '@shared/clickhouse';
import { startDemoClickHouse } from '../../scripts/demo/clickhouse.mts';
import { openActivityDb, type Db } from './activityDb';
import { ArchiveStore, type ArchiveFact } from './archiveStore';
import { ClickHouseStore } from './clickhouseStore';
import { ClickHouseUploader } from './clickhouseUploader';
import { parseActivityEvent } from './sse';

const dirs: string[] = [], dbs: Db[] = [], servers: Awaited<ReturnType<typeof startDemoClickHouse>>[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const server of servers.splice(0)) await server.close(); for (const db of dbs.splice(0)) if (db.open) db.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-clickhouse-')); dirs.push(dir);
  const file = path.join(dir, 'activity.db'), db = openActivityDb(file, 'ab'.repeat(32)); dbs.push(db);
  let store: ClickHouseStore;
  const archive = new ArchiveStore(db, { append: (f) => store.append(f) }); store = new ClickHouseStore(db, archive);
  return { db, archive, store, file, dir };
}
function record(sequence = 1, extra: Partial<CaptureRecord> = {}): CaptureRecord {
  return { id: 'capture-one', traceId: 'full-trace-0001', epoch: 'epoch-a', sequence, startedAt: new Date().toISOString(), method: 'POST', path: '/v1/responses', status: 200, state: 'complete', reason: '', request: 'private-content-for-upload', response: 'model text', requestType: 'application/json', responseType: 'text/event-stream', requestEncoding: '', responseEncoding: '', ...extra };
}
function observe(archive: ArchiveStore, trace = 'full-trace-0001') { archive.observe(parseActivityEvent(JSON.stringify({ request_id: `execution-${trace}`, trace_id: trace, session_id: 'session-a', model: 'alias', provider: 'codex' }))!); }
function ingest(archive: ArchiveStore, r = record()) { archive.ingest({ version: 1, epoch: r.epoch, dropped: 0, records: [r] }); }
const config = { ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, endpoint: 'http://127.0.0.1:8123' };
const lines = (facts: string) => facts.trim().split('\n').filter(Boolean).map((s) => JSON.parse(s));
const fact = (n = 0): ArchiveFact => ({ kind: 'attempt', traceId: `trace-${n}`, at: new Date().toISOString(), captureState: '', record: { n }, content: null });
function enable(store: ClickHouseStore) { store.configure(config); store.prepare(); }
async function server() { const s = await startDemoClickHouse(); servers.push(s); return s; }
function uploader(store: ClickHouseStore) { return new ClickHouseUploader({ status: async () => store.status(), prepare: async () => store.prepare(), acknowledge: async (t, d) => store.acknowledge(t, d), fail: async (t, n, e) => store.fail(t, n, e) }, () => ({ username: 'test-user', password: 'test-secret' })); }

export { dbs, setup, record, observe, ingest, config, lines, fact, enable, server, uploader };
