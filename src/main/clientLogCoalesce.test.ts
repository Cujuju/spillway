import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityEvent } from '@shared/types';
import { ActivityLog } from './activityStore';
import { importClientFile, type ImportedEvent } from './clientLogImport';

let dir: string;
const logs: ActivityLog[] = [];
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'spillway-coalesce-')); });
afterEach(() => { for (const log of logs.splice(0)) log.close(); rmSync(dir, { recursive: true, force: true }); });

function openLog(name: string): ActivityLog {
  const log = new ActivityLog({ activityDb: path.join(dir, `${name}.db`), legacyActivityDir: path.join(dir, 'legacy'), databaseKey: 'ab'.repeat(32), retentionDays: 30 });
  logs.push(log);
  return log;
}
async function parse(lines: object[]): Promise<ImportedEvent[]> {
  const file = path.join(dir, 'log.jsonl');
  writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
  const events: ImportedEvent[] = [];
  await importClientFile(file, 'claude', { checkpoint: () => undefined, importBatch: (_file, _state, batch) => { events.push(...batch); } });
  return events;
}
/** Adding a cost and subtracting it again leaves float residue in the sum. */
const roundCosts = (json: string) => JSON.parse(json, (key, value: unknown) => typeof value === 'number' && /cost/i.test(key) ? Number(value.toFixed(9)) : value) as unknown;
/** Every table in order with row ids, except the checkpoints and the counts of writes: the change log keeps which rows changed, not how often. */
function tables(log: ActivityLog): Record<string, unknown[]> {
  log.db.exec("UPDATE clickhouse_export SET source_id = ''"); // random per database
  const names = log.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[];
  const changed = log.db.prepare('SELECT DISTINCT request_id, total_key FROM activity_changes ORDER BY request_id, total_key').all();
  return Object.fromEntries(names.filter((n) => n !== 'client_log_checkpoints').map((name) => [name, name === 'activity_changes' ? changed :
    (log.db.prepare(`SELECT ${name === 'activity_totals' ? 'key, total' : '*'} FROM "${name}" ${name === 'activity_totals' ? 'ORDER BY rowid' : ''}`).all() as Record<string, unknown>[])
      .filter((r) => r.key !== 'bucket-watermark')
      .map((r) => name === 'activity_totals' ? { key: r.key, total: Object.entries(roundCosts(r.total as string) as object) } : r)]));
}

/** Fixed pseudo-random sequence, so a failure repeats. */
const random = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const proxyFor = (e: ActivityEvent, n: number, patch: Partial<ActivityEvent>): ActivityEvent => ({
  ...e, source: 'proxy', requestId: `proxy-${n}`, outcome: undefined, workspace: undefined, requestSettings: undefined, ...patch,
});

it('stores the blocks of a Claude response as one write', async () => {
  const at = new Date().toISOString();
  const events = await parse([1, 5, 9].map((output, n) => ({ type: 'assistant', timestamp: at, sessionId: 's', requestId: 'req',
    message: { id: 'msg', model: 'claude-opus-5-5', content: [{ type: n ? 'text' : 'thinking' }], usage: { input_tokens: 10, output_tokens: output } } })));
  const log = openLog('merged');
  const { watermark } = log.bucketSnapshot(null);
  log.importBatch('log', 'done', events);
  expect(log.bucketSnapshot(null).watermark).toBe(watermark + 1);
  expect(log.db.prepare("SELECT json_extract(event, '$.outputTokens') AS output, json_extract(event, '$.hasThinking') AS thinking FROM requests").all()).toEqual([{ output: 9, thinking: 1 }]);
});

it.each([1, 2, 3, 4, 5, 6])('leaves every table as storing each line alone does (seed %s)', async (seed) => {
  const next = random(seed);
  const pick = <T>(...values: T[]): T => values[Math.floor(next() * values.length)]!;
  // Local xx:59:58, so some responses cross the hour their totals are kept by.
  const start = new Date(); start.setHours(start.getHours() - 2, 59, 58, 0);
  let time = start.getTime();
  const lines: object[] = [{ type: 'api-request', params: { model: 'claude-opus-5-5', max_tokens: 1000 } }];
  let last: { id: string; model: string; input: number; effort: string } | undefined;
  for (let n = 0; n < 120; n++) {
    const response = last && next() < 0.1 ? last : { id: `msg_${n}`, model: pick('claude-opus-5-5', 'claude-haiku-5-5'), input: pick(10, 20, 30), effort: pick('high', 'low') };
    last = response;
    let output = pick(1, 2, 40);
    for (let block = pick(1, 2, 3, 4); block > 0; block--) {
      time += pick(1, 400, 1500);
      if (next() < 0.1) lines.push({ type: 'user', uuid: `u${lines.length}`, message: { content: pick<unknown>('hi', [{ type: 'tool_result', is_error: true }], [{ type: 'text', text: '[Request interrupted by user]' }]) } });
      lines.push({ type: 'assistant', timestamp: new Date(time).toISOString(), sessionId: 's', requestId: 'req', effort: response.effort, version: '1',
        message: { id: response.id, model: response.model, content: [{ type: pick('thinking', 'text') }], stop_reason: pick(null, 'end_turn', 'tool_use'),
          usage: { input_tokens: response.input, output_tokens: output, ...(next() < 0.5 ? { output_tokens_details: { thinking_tokens: pick(0, 1, 5) } } : {}) } } });
      output = Math.max(0, output + pick(0, 0, 3, 20, -1));
    }
    if (next() < 0.05) last = undefined;
  }
  const events = await parse(lines);
  const proxied = events.filter(() => next() < 0.15).map((e, n) => proxyFor(e, n, pick<Partial<ActivityEvent>>({}, { upstreamId: null })));
  const earlier = events.filter(() => next() < 0.05);
  const merged = openLog('merged');
  const separate = openLog('separate');
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  try {
    for (const log of [merged, separate]) {
      for (const e of proxied.slice(0, proxied.length / 2)) log.append(e);
      for (const e of earlier) log.importBatch('log', 'earlier', [e]);
    }
    merged.importBatch('log', 'done', events);
    for (const e of events) separate.importBatch('log', 'done', [e]);
    expect(merged.bucketSnapshot(null).watermark).toBeLessThan(separate.bucketSnapshot(null).watermark);
    for (const log of [merged, separate]) for (const e of proxied.slice(proxied.length / 2)) log.append(e);
  } finally { vi.useRealTimers(); }
  const expected = tables(separate);
  expect(expected.requests!.length).toBeGreaterThan(90);
  expect(expected.request_settings).toHaveLength(1);
  expect(tables(merged)).toEqual(expected);
});

it('writes nothing for a cleared response read again', async () => {
  const at = new Date().toISOString();
  const events = await parse([{ type: 'api-request', params: { model: 'claude-opus-5-5', max_tokens: 1000 } }, ...[1, 5].map((output) => ({ type: 'assistant', timestamp: at, sessionId: 's', requestId: 'req',
    message: { id: 'msg', model: 'claude-opus-5-5', content: [{ type: 'text' }], usage: { input_tokens: 10, output_tokens: output } } }))]);
  const log = openLog('cleared');
  expect(log.importBatch('log', 'done', events.map((e) => ({ ...e, refill: true })))).toBe(false);
  expect(log.db.prepare('SELECT count(*) FROM request_settings').pluck().get()).toBe(0);
});
