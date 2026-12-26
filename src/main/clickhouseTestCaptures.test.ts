import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { EVERY_REQUEST } from '@shared/activityScope';
import { CAPTURE_CHUNK_BYTES, DEFAULT_ARCHIVE_POLICY } from '@shared/archive';
import { ActivityHistory } from './activityHistory';
import { ActivityLog } from './activityStore';
import { stream } from './archiveStreams.fixture';
import { config, record, server, setup } from './clickhouse.fixture';
import * as http from './clickhouseHttp';
import { insertClickHouse } from './clickhouseHttp';
import { parseActivityEvent } from './sse';

const open: (ActivityHistory | ActivityLog)[] = [];
afterEach(() => { for (const item of open.splice(0)) item.close(); });
const setting = { provider: 'claude', model: 'claude-sonnet-4-6', effort: 'high' };
// Retain requests for the report while a one-day archive policy expires their bodies.
const capturedAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
const query = { from: 0, to: Date.now(), scope: EVERY_REQUEST };
const req = { query, setting, alternatives: [{ ...setting, effort: 'low' }], turns: 10 };
const reply = JSON.stringify({ content: [{ type: 'text', text: 'original' }] });
const request = (content: string) => JSON.stringify({ model: setting.model, messages: [{ role: 'user', content }] });

async function fixture(version: number, includeBodies = true) {
  const fake = await server();
  const target = { ...config, endpoint: fake.endpoint, cdcWire: version === 5, rawWire: version === 4, includeBodies };
  const device = () => {
    const { file, dir } = setup();
    const opts = { activityDb: file, legacyActivityDir: dir + '/legacy', databaseKey: 'ab'.repeat(32), retentionDays: 30 };
    const log = new ActivityLog(opts);
    open.push(log);
    log.archivePolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
    log.clickhouseConfigure(target);
    const read = async () => {
      const history = new ActivityHistory(opts, { config: target, local: log.activityOlderBoundaries().sourceId });
      open.push(history);
      await history.sync({}, []);
      return history;
    };
    const send = async () => {
      const signal = new AbortController().signal;
      for (let batch = log.clickhousePrepare(); batch; batch = log.clickhousePrepare()) {
        if (batch.pieces) await insertClickHouse(target, undefined, batch.pieces, signal, 'pieces');
        if (batch.rawPieces?.length) await insertClickHouse(target, undefined, batch.rawPieces, signal, 'pieces');
        if (batch.facts) await insertClickHouse(target, undefined, batch.facts, signal);
        log.clickhouseAcknowledge(batch.token, batch.destination);
      }
    };
    const capture = (id: string, traceId = 'shared-trace', body = request(id), sequence = 1, response = reply) => {
      const at = capturedAt;
      const e = parseActivityEvent(JSON.stringify({ at, request_id: id, trace_id: traceId, session_id: id, turn_key: id,
        model: setting.model, provider: setting.provider, reasoning_effort: setting.effort, input_tokens: 100, output_tokens: 20 }))!;
      log.append(e);
      log.archiveObserve(e);
      const records = version === 2
        ? [record(sequence, { traceId, startedAt: at, path: '/v1/messages', request: body, response })]
        : stream(gzipSync(body), Buffer.from(response), { encoding: 'gzip' }).map(r => ({ ...r, traceId, startedAt: at, path: '/v1/messages' }));
      log.archiveIngestBatch(records.map(r => ({ epoch: r.epoch, version: version === 2 ? 1 : 2, dropped: 0, records: [r] })));
    };
    return { log, send, capture, read };
  };
  return { fake, device };
}

const prepare = (history: ActivityHistory) => history.thinkingTestPrepare(req, new AbortController().signal);

it.each([2, 3, 4, 5])('recovers exported v%i bodies after local eviction without importing them', async version => {
  const { fake, device } = await fixture(version);
  const local = device();
  const body = JSON.stringify({ system: randomBytes(CAPTURE_CHUNK_BYTES * 2).toString('base64'), ...JSON.parse(request('evicted')) });
  local.capture('evicted', 'shared-trace', body);
  await local.send();
  local.log.archivePolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true, retentionDays: 1 });
  expect(local.log.archiveDetail('shared-trace')?.state).toBe('expired');
  const history = await local.read();
  fake.requests.length = 0;
  const { plan, samples } = await prepare(history);
  expect(plan).toMatchObject({ eligibleTurns: 1, replayableTurns: 1, clickhouseTurns: 1, skipped: [] });
  expect(samples[0]?.prompt).toBe('evicted');
  expect(JSON.stringify(samples)).not.toContain('system');
  expect(local.log.archiveDetail('shared-trace')?.state).toBe('expired');
  expect(local.log.clickhouseStatus().queued).toBe(0);
  expect(fake.requests.every(r => r.sql.startsWith('SELECT'))).toBe(true);
  expect(JSON.stringify(plan)).not.toContain('messages');
  expect(history.log.db.prepare("SELECT count(*) FROM facts WHERE record LIKE '%messages%user%'").pluck().get()).toBe(0);
});

it('matches the report across devices and keeps colliding trace IDs and local bodies separate', async () => {
  const { device, fake } = await fixture(5);
  const local = device(), other = device();
  local.capture('local');
  other.capture('other');
  await Promise.all([local.send(), other.send()]);
  const history = await local.read();
  fake.requests.length = 0;
  const { plan, samples } = await prepare(history);
  expect(plan).toMatchObject({ eligibleTurns: 2, replayableTurns: 2, clickhouseTurns: 1 });
  expect(plan.eligibleTurns).toBe(history.log.thinking(query, [])?.settings[0]?.turns);
  expect(samples).toHaveLength(2);
  expect(samples.map(s => s.prompt).sort()).toEqual(['local', 'other']);
  expect(fake.requests.filter(r => r.sql.includes(' AS piece,'))).toHaveLength(1);
  expect(local.log.db.prepare('SELECT count(*) FROM requests').pluck().get()).toBe(1);
  fake.behavior.status = 503;
  const fallback = await prepare(history);
  expect(fallback.samples.map(s => s.prompt)).toEqual(['local']);
  expect(fallback.plan.skipped).toEqual([{ reason: 'ClickHouse captures unavailable', turns: 1 }]);
});

it('rejects corrupt bytes and missing pieces before replay', async () => {
  const { device, fake } = await fixture(5);
  const other = device();
  other.capture('bad');
  await other.send();
  const history = await device().read();
  const first = [...fake.pieces.values()][0]!;
  first.bytes = Buffer.alloc(first.bytes.length);
  expect((await prepare(history)).plan.skipped).toEqual([{ reason: 'incomplete ClickHouse capture', turns: 1 }]);
  fake.pieces.clear();
  expect((await prepare(history)).samples).toHaveLength(0);
});

it('does not count metadata-only wire exports or read their pieces', async () => {
  const { device, fake } = await fixture(5, false);
  const other = device();
  other.capture('without-content');
  await other.send();
  const history = await device().read();
  expect((await prepare(history)).plan).toMatchObject({ eligibleTurns: 1, replayableTurns: 0, skipped: [{ reason: 'no exported body in ClickHouse', turns: 1 }] });
  expect(fake.requests.some(r => r.sql.includes(' AS piece,'))).toBe(false);
});

it('fetches only sampled bodies and applies the same replay checks to shared requests', async () => {
  const { device, fake } = await fixture(2);
  const other = device();
  const count = req.turns + 2;
  for (let i = 1; i <= count; i++) other.capture(`request-${i}`, `trace-id-${i}`, request(String(i)), i);
  await other.send();
  const history = await device().read();
  const { plan, samples } = await prepare(history);
  expect(plan).toMatchObject({ eligibleTurns: count, replayableTurns: count, clickhouseTurns: req.turns });
  expect(samples).toHaveLength(req.turns);
  expect(fake.requests.filter(r => r.sql.includes(' AS piece,'))).toHaveLength(req.turns);
  expect(fake.requests.some(r => r.sql.startsWith('SELECT response'))).toBe(false);
  for (const piece of fake.pieces.values()) piece.bytes = String(piece.bytes).replace('"messages"', '"rejected"');
  expect((await prepare(history)).samples).toHaveLength(0);
});

it.each([3, 4, 5])('verifies the contextual response separately from the standalone request in v%i', async version => {
  const { device, fake } = await fixture(version);
  const local = device(), remote = device();
  const capture = (owner: typeof local, label: string) => owner.capture(label, 'shared-trace',
    JSON.stringify({ messages: [{ role: 'user', content: 'Prior' }, { role: 'assistant', content: label }, { role: 'user', content: label + '?' }] }),
    1, JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: label + '!' }] }));
  capture(local, 'local');
  capture(remote, 'remote');
  await remote.send();
  const history = await local.read();
  const review = () => history.thinkingTestPrepare({ ...req, assessment: 'contextual' }, new AbortController().signal);
  const result = await review();
  expect(result.plan.skipped).toEqual([]);
  expect(result.plan.clickhouseTurns).toBe(1);
  expect(result.samples.map(s => [s.prompt, s.context?.messages.at(-1)?.text, s.context?.outcome]).sort()).toEqual([
    ['local?', 'local', 'local!'], ['remote?', 'remote', 'remote!'],
  ]);
  const response = [...fake.pieces.values()].at(-1)!;
  response.bytes = Buffer.alloc(response.bytes.length);
  expect((await prepare(history)).samples).toHaveLength(2);
  const damaged = await review();
  expect(damaged.plan.skipped).toEqual([{ reason: 'incomplete ClickHouse capture', turns: 1 }]);
  expect(damaged.samples.map(s => s.prompt)).toEqual(['local?']);
});

it('reads a legacy inline reply only for the reviewed source, trace and revision', async () => {
  const { device, fake } = await fixture(2);
  const remote = device();
  remote.capture('legacy', 'shared-trace', JSON.stringify({ messages: [
    { role: 'user', content: 'Prior' }, { role: 'assistant', content: 'Answer' }, { role: 'user', content: 'Follow-up' },
  ] }), 1, JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Final' }] }));
  await remote.send();
  const history = await device().read();
  const facts = [...fake.rows.values()].filter(row => row.kind === 'capture' || row.kind === 'snapshot');
  const fact = facts.at(-1)!;
  // The demo server projects the original request-only metadata columns.
  const send = http.clickhouseRequest;
  const requests = vi.spyOn(http, 'clickhouseRequest').mockImplementation(async (...args) => {
    const [, , sql, , options] = args;
    if (sql.startsWith('SELECT response')) {
      if (!options || !('params' in options)) throw new Error('Missing identity');
      expect(options.params).toEqual({ origin: fact.source_id, trace: fact.trace_id, revision: String(fact.seq) });
      return JSON.stringify({ response: fact.response });
    }
    const result = await send(...args);
    if (!sql.startsWith('SELECT trace_id, thread_id, schema_version')) return result;
    return result.trim().split('\n').map(line => {
      const data = JSON.parse(line);
      return JSON.stringify({ ...data, revision: String(facts.find(row => row.kind === data.kind)!.seq) });
    }).join('\n');
  });
  expect((await prepare(history)).samples[0]?.context).toBeUndefined();
  expect(requests.mock.calls.some(call => call[2].startsWith('SELECT response'))).toBe(false);
  const result = await history.thinkingTestPrepare({ ...req, assessment: 'contextual' }, new AbortController().signal);
  expect(result.samples[0]?.context?.outcome).toBe('Final');
});
