import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { type CaptureRecord } from '@shared/archive';
import { openActivityDb, type Db } from './activityDb';
import { ArchiveStore } from './archiveStore';
import { parseActivityEvent } from './sse';

const dirs: string[] = [], dbs: Db[] = [];
afterEach(() => { for (const db of dbs.splice(0)) if (db.open) db.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-archive-')); dirs.push(dir);
  const file = path.join(dir, 'activity.db');
  const db = openActivityDb(file, 'ab'.repeat(32)); dbs.push(db);
  return { db, store: new ArchiveStore(db), file };
}
function record(sequence = 1, extra: Partial<CaptureRecord> = {}): CaptureRecord {
  return { id: `capture-${sequence}`, traceId: `inbound-full-${sequence}`, epoch: 'epoch-a', sequence, startedAt: new Date().toISOString(), method: 'POST', path: '/v1/responses', status: 200, state: 'complete', reason: '', request: '{"input":"needle private prompt"}', response: 'data: {"output":"response text"}', requestType: 'application/json', responseType: 'text/event-stream', requestEncoding: '', responseEncoding: '', ...extra };
}
function observe(store: ArchiveStore, trace = 'inbound-full-1', request = 'execution-1') {
  store.observe(parseActivityEvent(JSON.stringify({ request_id: request, trace_id: trace, session_id: 'claude:session', provider: 'claude', model: 'opus' }))!);
}

export { dbs, setup, record, observe };
