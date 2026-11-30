import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { type TraceQuery } from '@shared/sessionTrace';
import type { ActivityEvent } from '@shared/types';
import { ActivityLog } from './activityStore';
import { openActivityDb } from './activityDb';
import { parseActivityEvent } from './sse';

const dirs: string[] = [], logs: ActivityLog[] = [];
afterEach(() => { for (const log of logs.splice(0)) log.close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const at = new Date(Date.now() - 60_000).toISOString();
let sequence = 0;
const event = (patch: Partial<ActivityEvent> = {}): ActivityEvent => ({ ...parseActivityEvent(JSON.stringify({ at,
  request_id: `execution-${++sequence}`, trace_id: `full-inbound-${sequence}`, session_id: 'claude:main',
  provider: 'claude', model: 'claude-opus-5-5', alias: 'coding', reasoning_effort: 'high',
  auth_index: 'account-a', latency_ms: 1100, ttft_ms: 200, input_tokens: 1000, output_tokens: 100, cached_tokens: 500 }))!, ...patch });
function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'spillway-traces-')); dirs.push(dir);
  const config = { activityDb: path.join(dir, 'activity.db'), legacyActivityDir: path.join(dir, 'legacy'), databaseKey: 'ab'.repeat(32), retentionDays: 30 };
  const log = new ActivityLog(config); logs.push(log);
  const observe = (e: ActivityEvent) => { const stored = log.append(e); log.archiveObserve(stored ?? e); return e; };
  const edit = (fn: (db: ReturnType<typeof openActivityDb>) => void) => { log.close(); const db = openActivityDb(config.activityDb, config.databaseKey); try { fn(db); } finally { db.close(); } };
  return { log, config, observe, edit };
}
const query: TraceQuery = { from: new Date(Date.parse(at) - 86_400_000).toISOString(), to: new Date(Date.parse(at) + 30_000).toISOString(), sort: 'cost' };

export { at, event, logs, query, sequence, setup };
