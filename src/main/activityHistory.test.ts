import { afterEach, expect, it, vi } from 'vitest';
import { localDay } from '@shared/activityCounts';
import { EVERY_REQUEST as scope } from '@shared/activityScope';
import { CLICKHOUSE_BATCH_ROWS } from '@shared/clickhouse';
import { DEFAULT_ARCHIVE_POLICY } from '@shared/archive';
import { annotation, captureRecord } from './test/evalFixtures';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { identityKey, identityKeySql } from './usageLedger';
import { addToTotals } from './activityTotals';
import { ActivityHistory } from './activityHistory';
import { ActivityLog } from './activityStore';
import { ACTIVITY_FILES } from './activityStorage';
import { config, lines, server, setup } from './clickhouse.fixture';
import { parseActivityEvent } from './sse';
import type { DemoClickHouseRow } from '../../scripts/demo/clickhouse.mts';

const close: (ActivityLog | ActivityHistory)[] = [];
afterEach(() => { for (const log of close.splice(0)) log.close(); });
const at = Date.now() - 60_000;
const iso = new Date(at).toISOString();
const day = localDay(at);
const event = (id: string, time = at) => parseActivityEvent(JSON.stringify({
  at: new Date(time).toISOString(), request_id: id, model: 'gpt-6.1-sol', provider: 'codex', session_id: id, turn_key: id,
  input_tokens: 100, output_tokens: 20, reasoning_effort: 'high',
}))!;
const row = (kind: string, seq: number, data: unknown, key = String(seq), source = 'other'): DemoClickHouseRow =>
  ({ kind, seq, source_id: source, record_key: key, record_json: JSON.stringify(data), at: iso });

async function pair() {
  const { file, dir } = setup();
  const fake = await server();
  const opts = { activityDb: file, legacyActivityDir: dir + '/legacy', databaseKey: 'ab'.repeat(32), retentionDays: 7 };
  const local = new ActivityLog(opts);
  const target = { ...config, endpoint: fake.endpoint };
  local.clickhouseConfigure(target);
  const source = local.activityOlderBoundaries().sourceId;
  close.push(local);
  const open = (tablePrefix = target.tablePrefix, pageRows = CLICKHOUSE_BATCH_ROWS) => {
    const history = new ActivityHistory(opts, { config: { ...target, tablePrefix }, local: source, pageRows });
    close.push(history);
    return history;
  };
  const send = () => {
    for (let batch = local.clickhousePrepare(); batch; batch = local.clickhousePrepare()) {
      fake.addRows(lines(batch.facts));
      local.clickhouseAcknowledge(batch.token, batch.destination);
    }
  };
  return { local, history: open(), open, fake, source, send, dir };
}

it('resumes shared history across reader restarts and fetches only rows above the saved high', async () => {
  const { history, open, fake } = await pair();
  fake.addRows([row('request', 7, event('first'))]);
  await history.sync({}, []);
  const events = history.day(day), totals = history.log.totalsList();
  history.close();

  fake.requests.length = 0;
  const second = open();
  await second.sync({}, []);
  expect(fake.requests.map(r => r.sql)).toEqual([expect.stringContaining('max(seq) AS high')]);
  expect(second.day(day)).toEqual(events);
  expect(second.log.totalsList()).toEqual(totals);
  second.close();

  fake.requests.length = 0;
  fake.addRows([row('request', 8, event('next'))]);
  const third = open();
  await third.sync({}, []);
  const pages = fake.requests.filter(r => r.sql.includes('{after:UInt64}'));
  expect(pages.map(r => new URL(r.url, fake.endpoint).searchParams.get('param_after'))).toEqual(['7']);
  expect(third.day(day).map(e => e.requestId).sort()).toEqual(['first', 'next']);
});

it.each([
  ['newer rows', 9], ['a late row its cursor already passed', 4],
])('resumes an interrupted first load at its last stored page, with %s since', async (_, added) => {
  const { fake, open } = await pair();
  const page = 3, time = (seq: number) => at + seq;
  const request = (seq: number) => ({ ...row('request', seq, event(String(seq), time(seq))), at: new Date(time(seq)).toISOString() });
  fake.addRows([1, 2, 3, 5, 6, 7, 8].map(request));
  // The third page never arrives.
  const push = fake.requests.push.bind(fake.requests);
  const cursors = () => fake.requests.filter(r => r.sql.includes('{after:UInt64}')).map(r => new URL(r.url, fake.endpoint).searchParams.get('param_cursor'));
  fake.requests.push = (r) => { const n = push(r); fake.behavior.disconnect = cursors().length === 3; return n; };
  const first = open(undefined, page);
  await expect(first.sync({}, [])).rejects.toThrow('ClickHouse connection failed');
  expect(cursors()).toEqual(['0', '3', '7']);
  first.close();

  fake.requests.length = 0;
  fake.requests.push = push;
  fake.behavior.disconnect = false;
  fake.addRows([request(added)]);
  const second = open(undefined, page);
  await second.sync({}, []);
  // Newer rows arrive as a delta. A row missed below the cursor fails the count check, which reloads the source.
  expect(cursors()).toEqual(added > 8 ? ['7', '0'] : ['7', '0', '3', '6']);
  expect(second.day(day).map(e => Number(e.requestId)).sort()).toEqual([1, 2, 3, 5, 6, 7, 8, added].sort());
  expect(second.log.db.prepare('SELECT count(*) FROM history.fills').pluck().get()).toBe(0);
});

it('retries a large page that never arrives at the smaller size and stays there', async () => {
  const { fake, open } = await pair();
  fake.addRows(Array.from({ length: CLICKHOUSE_BATCH_ROWS + 1 }, (_, i) => row('coverage', i + 1, { source: 'proxy' })));
  const limits = () => fake.requests.filter(r => r.sql.includes('{after:UInt64}')).map(r => Number(new URL(r.url, fake.endpoint).searchParams.get('param_limit')));
  const push = fake.requests.push.bind(fake.requests);
  fake.requests.push = (r) => { const n = push(r); fake.behavior.disconnect = limits().at(-1)! > CLICKHOUSE_BATCH_ROWS; return n; };
  const history = open(undefined, 5 * CLICKHOUSE_BATCH_ROWS);
  await history.sync({}, []);
  expect(limits()).toEqual([5 * CLICKHOUSE_BATCH_ROWS, CLICKHOUSE_BATCH_ROWS, CLICKHOUSE_BATCH_ROWS]);
  expect(history.log.db.prepare('SELECT count(*) FROM facts').pluck().get()).toBe(CLICKHOUSE_BATCH_ROWS + 1);
});

it('drops a partially loaded source when the source vanishes before restart', async () => {
  const { history, open, fake } = await pair();
  fake.addRows(Array.from({ length: CLICKHOUSE_BATCH_ROWS }, (_, i) => row('request', i + 1, event(String(i)))));
  fake.addRows([row('request', CLICKHOUSE_BATCH_ROWS + 1, null)]);
  await expect(history.sync({}, [])).rejects.toThrow('Invalid history data');
  expect(history.log.db.prepare('SELECT count(*) FROM facts').pluck().get()).toBe(CLICKHOUSE_BATCH_ROWS);
  history.close();

  fake.behavior.body = '\n'; // Empty source list.
  const next = open();
  await next.sync({}, []);
  expect(next.log.db.prepare('SELECT count(*) FROM facts').pluck().get()).toBe(0);
});

it('packs merged requests into full pages, whatever order they arrive in', async () => {
  const { history, fake } = await pair();
  fake.addRows(Array.from({ length: 1_000 }, (_, i) => row('request', i + 1, event(String(i)))));
  await history.sync({}, []);
  // Descending ids split every page in half.
  const wasted = history.log.db.prepare("SELECT 1.0 * sum(unused) / sum(pgsize) FROM dbstat('temp') WHERE name='extra_requests'").pluck();
  expect(wasted.get()).toBeLessThan(0.3);
});

it('clears cached facts and heads before reading a different table prefix', async () => {
  const { history, open, fake } = await pair();
  fake.addRows([row('request', 1, event('old'))]);
  await history.sync({}, []);
  history.close();
  fake.addRows([row('request', 1, event('new'), 'new')]);
  const next = open('other_prefix');
  expect(next.log.db.prepare('SELECT count(*) FROM facts').pluck().get()).toBe(0);
  await next.sync({}, []);
  expect(next.day(day).map(e => e.requestId)).toEqual(['new']);
});

it('recreates an unreadable history cache', async () => {
  const { history, open, fake, dir } = await pair();
  history.close();
  writeFileSync(path.join(dir, ACTIVITY_FILES.historyCache), 'garbage');
  fake.addRows([row('request', 1, event('restored'))]);
  const next = open();
  await next.sync({}, []);
  expect(next.day(day).map(e => e.requestId)).toEqual(['restored']);
});

it('combines concurrent devices once across Activity without writing local rows', async () => {
  const { history, local, fake, send } = await pair();
  const a = event('a'), b = event('b');
  local.append(a);
  send();
  fake.addRows([row('request', 1, a), row('request', 2, b), row('request', 3, b, '2'),
    row('conversation-title', 4, { sessionId: 'b', title: 'Remote' }, 'b')]);
  const read = await history.sync({}, []);
  expect(read.buckets.map(b => b.requests)).toEqual([1]);
  const log = history.log;
  expect(log.totalsList().map(t => t.requests)).toEqual([2]);
  expect(log.daySummaries(scope)).toMatchObject([{ requests: 2 }]);
  expect(log.day(day).map(e => e.requestId)).toEqual(['a','b']);
  expect(history.page({ day, before: null, failedOnly: false, scope }).events).toHaveLength(2);
  const q = { from: at - 3_600_000, to: Date.now(), scope };
  expect(log.waste(q)?.requests).toBe(2);
  expect(history.compare(q)?.combos[0]?.whole.requests).toBe(2);
  expect(log.thinking(q, [])?.coveredDays).toBe(1);
  expect(log.driftQuery({ from: day, to: day, scope }).series).toHaveLength(1);
  expect(log.health(scope).models.length).toBeGreaterThan(0);
  expect(log.traceQuery({}).nodes).toHaveLength(2);
  expect(history.names(['b'])).toEqual({ b: 'Remote' });
  expect(local.day(day)).toHaveLength(1);
  expect(local.clickhouseStatus().queued).toBe(0);
  expect((await history.sync({}, [])).changed).toBe(false);
  fake.addRows([row('request', 5, { ...b, failed: true }, '2')]);
  await history.sync({}, []);
  expect(log.day(day, true).map(e => e.requestId)).toEqual(['b']);
  fake.behavior.status = 503;
  await expect(history.sync({}, [])).rejects.toThrow('503');
});

it.each(['proxy','client-log'] as const)('matches local %s usage against a remote counterpart before local export', async source => {
  const { history, local, fake } = await pair();
  const proxy = { ...event('proxy'), upstreamId: 'shared' };
  const client = { ...event('client'), source: 'client-log' as const, upstreamId: 'shared', client: 'Codex' };
  local.append(source === 'proxy' ? proxy : client);
  fake.addRows([row('request', 1, source === 'proxy' ? client : proxy)]);
  await history.sync({}, []);
  expect(history.log.day(day).map(e => e.requestId)).toEqual(['proxy']);
  expect(history.log.totalsList()).toMatchObject([{ requests: 1, source: 'proxy' }]);
  expect(local.day(day)).toHaveLength(1);
});

it('restores exported details after local retention changes with no new ClickHouse rows', async () => {
  const { history, local, send } = await pair();
  const old = event('old', at - 20 * 86_400_000);
  await local.setRetention(30);
  local.importEvents([old]);
  send();
  await history.sync({}, []);
  expect(history.log.daySummaries(scope)).toMatchObject([{ requests: 1 }]);
  await local.setRetention(7);
  await local.prune();
  expect(local.days()).toEqual([]);
  await history.sync({}, []);
  expect(history.log.daySummaries(scope)).toMatchObject([{ requests: 1 }]);
});

it('preserves pre-retention uploads through pruning and local row ID reuse', async () => {
  const { history, local, send } = await pair();
  const old = event('old', at - 20 * 86_400_000);
  local.importEvents([old]);
  await local.prune();
  expect(local.days()).toEqual([]);
  local.append(event('new'));
  send();
  await local.setRetention(30);
  const result = await history.sync({}, []);
  expect(result.buckets).toEqual([]);
  expect(history.log.days()).toEqual([day, localDay(Date.parse(old.at))]);
  expect(history.log.totalsList().map(t => t.requests)).toEqual([1, 1]);
  expect(local.clickhouseStatus().discarded).toBe(0);
});

it('paginates overlapping local and remote days in time order', async () => {
  const { local, history, fake } = await pair();
  const noon = Date.parse(day + 'T12:00:00');
  local.append(event('local', noon));
  fake.addRows([row('request', 1, event('later', noon + 1000)), row('request', 1, event('earlier', noon - 1000), 'x', 'third')]);
  await history.sync({}, []);
  const events = history.day(day);
  expect(events.map(e => e.requestId)).toEqual(['later', 'local', 'earlier']);
  expect(history.page({ day, before: events[0]!.id, failedOnly: false, scope }).events).toEqual(events.slice(1));
  expect(history.page({ day, before: events[1]!.id, failedOnly: false, scope }).events).toEqual(events.slice(2));
});

it('applies old account links after reconciling totals in each source account and time zone', async () => {
  const { history, fake } = await pair();
  const account = { provider: 'codex', key: 'same-login', authIndex: 'local' };
  const old = new Date(at - 30 * 86_400_000).toISOString();
  const accounts = { a: { ...account, authIndex: 'first' }, b: { ...account, authIndex: 'second' } };
  const a = { ...event('a'), authIndex: 'first' }, b = { ...event('b'), authIndex: 'second' };
  const first = addToTotals(new Map(), a), second = addToTotals(new Map(), b);
  // The first device recorded a half-hour-offset bucket. Both devices retained fewer details than totals.
  const halfHour = 30 * 60_000;
  const start = Math.floor((at - halfHour) / (2 * halfHour)) * 2 * halfHour + halfHour;
  fake.addRows([{ ...row('usage-sample', 1, { at: old, used: {}, accounts }), at: old },
    row('request', 2, a), row('request', 3, b),
    row('total', 4, { key: 'a', total: { ...first, start, requests: 3 } }),
    row('total', 5, { key: 'b', total: { ...second, requests: 10 } })]);
  const { buckets } = await history.sync({ desktop: account }, [{ ...account, id: 'desktop', planLabel: null, windows: [] }]);
  expect(buckets.reduce((n, b) => n + b.requests, 0)).toBe(13);
  expect(history.day(day).map(e => e.authIndex)).toEqual(['local', 'local']);
});

it('preserves daily baselines and residual spend after source-side reconciliation', async () => {
  const { history, fake } = await pair();
  const a = { ...event('a'), source: 'client-log' as const }, b = { ...event('b'), source: 'client-log' as const };
  const daily = addToTotals(new Map(), a);
  delete daily.start;
  fake.addRows([row('request', 1, a), row('request', 2, b), row('request', 3, b),
    row('coverage', 4, { source: 'client-log', matched: 1 }, identityKey(a)),
    { ...row('total', 5, { key: 'daily', total: { ...daily, requests: 5 } }), at: new Date(day + 'T00:00:00').toISOString() }]);
  await history.sync({}, []);
  expect(history.day(day).map(e => e.requestId)).toEqual(['b']);
  expect(history.log.totalsList()).toMatchObject([{ requests: 5 }]);
});

it('uses remote coverage for a local transcript and reserves a matched proxy against heuristic reuse', async () => {
  const { history, local, fake } = await pair();
  const proxy = event('p'), client = { ...proxy, source: 'client-log' as const, client: 'Codex', requestId: 'c' };
  local.append(client);
  const coverage = { provider: 'codex', client: 'Codex', matched: 1, matchable: 1 };
  fake.addRows([row('coverage', 1, { ...coverage, source: 'proxy' }, identityKey(proxy)),
    row('coverage', 2, { ...coverage, source: 'client-log' }, identityKey(client))]);
  await history.sync({}, []);
  expect(history.coverage().clients).toMatchObject([{ requests: 1, viaProxy: 1 }]);
  local.append({ ...client, requestId: 'retry' });
  fake.addRows([row('request', 3, proxy)]);
  await history.sync({}, []);
  expect(history.day(day).map(e => e.requestId).sort()).toEqual(['p', 'retry']);
});

it('looks up trace attempts through indexed identities on both sides of the union', async () => {
  const { history } = await pair();
  const plan = history.log.db.prepare(`EXPLAIN QUERY PLAN SELECT identity FROM archive_attempts aa
    WHERE NOT EXISTS(SELECT 1 FROM requests WHERE ${identityKeySql('event')}=aa.identity)`).all() as { detail: string }[];
  const steps = plan.map(p => p.detail).join('\n');
  for (const index of ['extra_identity', 'requests_trace_identity', 'requests_by_trace', 'extra_trace']) {
    expect(steps).toContain('SEARCH');
    expect(steps).toMatch(new RegExp('SEARCH .*' + index));
  }
});

it('catches late rows below a moving cursor and ignores physical retries', async () => {
  const { history, fake } = await pair();
  const first = row('request', 2, event('first'));
  fake.addRows([first, first]);
  await history.sync({}, []);
  fake.addRows([row('request', 1, event('late')), row('request', 3, event('latest'))]);
  await history.sync({}, []);
  expect(history.log.day(day).map(e => e.requestId).sort()).toEqual(['first', 'late', 'latest']);
});

it('exports replay metadata and ignores a late completion after local case deletion', async () => {
  const { local, fake, send } = await pair();
  local.archivePolicy({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true });
  local.archiveIngest({ version: 1, epoch: 'test-epoch', dropped: 0, records: [captureRecord()] });
  const entry = local.evalCreate(randomUUID(), 'trace-synthetic-001', annotation(), true);
  const summary = { id: randomUUID(), at: iso, caseId: entry.id, revision: entry.revision,
    state: 'complete' as const, comparison: 'pass' as const, httpStatus: 200 };
  local.saveReplay(summary);
  expect(local.evalList()[0]?.replay).toEqual(summary);
  send();
  expect([...fake.rows.values()].filter(r => r.kind === 'eval-replay').map(r => JSON.parse(r.record_json))).toEqual([summary]);
  local.evalDelete(entry.id);
  local.saveReplay({ ...summary, id: randomUUID() });
  expect(local.db.prepare('SELECT count(*) FROM eval_replays').pluck().get()).toBe(0);
});

it('continues past tied timestamps and combines canaries, tests, coverage and replay outcomes', async () => {
  const { history, fake } = await pair();
  const test = { state: 'complete', startedAt: iso, id: 'test', setting: { model: 'example' }, results: [], grades: [] };
  const annotation = { title: 'Remote case', notes: '', expectedOutcome: '', assertions: [],
    context: { repository: '', revision: '', workspace: 'unknown', notes: '' } };
  fake.addRows([row('canary', 1, { id: 'c', at: iso }, 'c'),
    row('thinking-test', 2, { test, settingKey: 'setting' }),
    row('coverage', 3, { source: 'proxy', matchable: 1 }),
    row('coverage', 4, { source: 'client-log', matched: 1, provider: 'codex', client: 'Codex' }),
    row('eval-case', 5, { id: 'case', revision: 1, createdAt: iso, annotation }),
    row('eval-replay', 6, { caseId: 'case', revision: 1, comparison: 'pass', at: iso }),
    ...Array.from({ length: CLICKHOUSE_BATCH_ROWS }, (_, i) => row('request', i + 7, event(String(i))))]);
  await history.sync({}, []);
  expect(history.log.day(day)).toHaveLength(CLICKHOUSE_BATCH_ROWS);
  expect(history.log.canaryResults({ from: day, to: day })).toEqual([{ id: 'c', at: iso }]);
  expect(history.log.thinkingTests()).toEqual({ setting: test });
  expect(history.coverage().clients).toMatchObject([{ requests: 1, viaProxy: 1 }]);
  expect(history.evalList()).toMatchObject([{ remote: true, annotation, replay: { comparison: 'pass' } }]);
});

it('aggregates shared daySummaries across local and remote rows without temp B-trees', async () => {
  const { history, local, fake } = await pair();
  const base = new Date(at);
  const prevMs = new Date(base.getFullYear(), base.getMonth(), base.getDate() - 1, 12).getTime(), prevDay = localDay(prevMs);
  local.append({ ...event('l1'), authIndex: 'a1' });
  local.append({ ...event('l2', prevMs), authIndex: 'a2', failed: true });
  fake.addRows([
    row('request', 1, { ...event('r1'), authIndex: 'a2', failed: true }),
    row('request', 2, { ...event('r2', prevMs), authIndex: 'a1' }),
  ]);
  await history.sync({}, []);
  const db = history.log.db;
  const origPrepare = db.prepare.bind(db);
  const plans: string[] = [];
  db.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    if (/\bFROM requests\b/.test(sql)) {
      const origIter = stmt.iterate.bind(stmt);
      stmt.iterate = ((...args: unknown[]) => {
        plans.push((origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join('\n'));
        return origIter(...args);
      }) as typeof stmt.iterate;
    }
    return stmt;
  }) as typeof db.prepare;
  try {
    for (const s of [scope, { accounts: ['a1', 'a2'], clients: null }]) {
      expect(history.log.daySummaries(s).map((d) => [d.day, d.requests, d.failed])).toEqual([
        [day, 2, 1], [prevDay, 2, 1],
      ]);
    }
  } finally { db.prepare = origPrepare; }
  expect(plans).toHaveLength(2);
  for (const plan of plans) expect(plan).not.toContain('TEMP B-TREE');
});

it('repeats a merge that failed, though its facts are already stored', async () => {
  const { history, fake } = await pair();
  await history.sync({}, []);
  fake.addRows([row('request', 7, event('kept'))]);
  vi.spyOn(history.log, 'pricesChanged').mockImplementationOnce(() => { throw new Error('merge failed'); });
  await expect(history.sync({}, [])).rejects.toThrow('merge failed');
  expect((await history.sync({}, [])).changed).toBe(true);
  expect(history.day(day).map(e => e.requestId)).toEqual(['kept']);
});

it.each([1, 2, 3, 4, 5, 6])('skips merges that cannot change the result, and only those (seed %i)', async (seed) => {
  const { local, history, open, fake, send } = await pair();
  const forced = open();
  const rebuild = vi.spyOn(history.log, 'pricesChanged');
  let state = seed;
  const random = (n: number) => { state = (state * 48_271) % 2_147_483_647; return state % n; };
  // Few enough conversations that devices often hold the same request or the two halves of one.
  const make = (n: number) => {
    const k = random(20), transcript = random(2) === 0, known = random(3) > 0;
    return { ...event(transcript ? `log-${k}` : `proxy-${n}`, at - k * 1000), source: transcript ? 'client-log' as const : 'proxy' as const,
      sessionId: `session-${k}${random(4) ? '' : ':agent:x'}`, upstreamId: known ? `up-${k}` : null, inputTokens: 100 + k };
  };
  const tables = (h: ActivityHistory) => ({
    ...Object.fromEntries(['extra_requests', 'extra_totals', 'replaced_clients'].map(t => [t, h.log.db.prepare(`SELECT * FROM ${t} ORDER BY key`).all()])),
    coverage: h.coverage(), requests: h.log.db.prepare('SELECT id,event FROM requests ORDER BY id').all(),
  });
  for (let n = 1; n <= 30; n++) {
    const e = make(n);
    if (random(4) === 0) fake.addRows([row('request', n * 2, e), row('coverage', n * 2 + 1, { source: e.source, provider: e.provider, client: e.client, matched: 0, matchable: true }, identityKey(e))]);
    else if (e.source === 'client-log') local.importEvents([e]);
    else local.append(e);
    // Local changes count before ClickHouse returns them, too.
    if (random(2)) send();
    const { buckets } = await history.sync({}, []);
    forced.setPrices({});
    expect(buckets).toEqual((await forced.sync({}, [])).buckets);
    expect(tables(history)).toEqual(tables(forced));
  }
  expect(rebuild.mock.calls.length).toBeLessThan(25);
});

it('leaves the merged tables alone when only this device exported', async () => {
  const { local, history, fake, send } = await pair();
  // A device's first export, and a new oldest local day, always merge.
  local.append(event('earlier'));
  send();
  fake.addRows([row('request', 1, event('remote'))]);
  await history.sync({}, []);
  const rebuild = vi.spyOn(history.log, 'pricesChanged');
  local.append(event('mine'));
  send();
  expect((await history.sync({}, [])).changed).toBe(false);
  expect(history.day(day).map(e => e.requestId).sort()).toEqual(['earlier', 'mine', 'remote']);
  fake.addRows([row('conversation-title', 2, { title: 'Shared' }, 'remote')]);
  expect((await history.sync({}, [])).changed).toBe(true);
  expect(rebuild).not.toHaveBeenCalled();
  // The same request, first seen on the other device, now arrives here too.
  fake.addRows([row('request', 3, event('both'))]);
  await history.sync({}, []);
  local.append(event('both'));
  send();
  expect((await history.sync({}, [])).changed).toBe(true);
  expect(history.day(day).map(e => e.requestId).sort()).toEqual(['both', 'earlier', 'mine', 'remote']);
});

it.each(['reprices', 'pairs'] as const)('merges again when this device %s a request that another device already completed', async (change) => {
  const { local, history, open, fake } = await pair();
  const log = { ...event('log'), source: 'client-log' as const, sessionId: 's', upstreamId: 'up' };
  local.importEvents([log]);
  fake.addRows([row('request', 1, { ...event('theirs'), sessionId: 's', upstreamId: 'up' })]);
  await history.sync({}, []);
  expect(history.day(day).map(e => e.requestId)).toEqual(['theirs']);
  if (change === 'pairs') local.append({ ...event('ours'), sessionId: 's', upstreamId: 'up' });
  else local.db.prepare("UPDATE usage_identities SET event=json_set(event,'$.costUsd',5)").run();
  const { buckets } = await history.sync({}, []);
  const fresh = open();
  expect(buckets).toEqual((await fresh.sync({}, [])).buckets);
  expect(history.day(day).map(e => e.requestId)).toEqual(fresh.day(day).map(e => e.requestId));
  expect((await history.sync({}, [])).changed).toBe(false);
});

it('merges again when a pruned request this device paired comes back from ClickHouse', async () => {
  const { local, history, open, fake, source, send } = await pair();
  local.append(event('kept'));
  // The first export always merges.
  send();
  local.append({ ...event('pruned'), sessionId: 's', upstreamId: 'up' });
  local.importEvents([{ ...event('log'), source: 'client-log' as const, sessionId: 's', upstreamId: 'up' }]);
  fake.addRows([row('request', 1, event('remote'))]);
  await history.sync({}, []);
  local.db.prepare("DELETE FROM requests WHERE json_extract(event,'$.requestId')='pruned'").run();
  fake.addRows([{ ...row('request', 1_000, { ...event('pruned'), sessionId: 's', upstreamId: 'up' }), source_id: source }]);
  await history.sync({}, []);
  const fresh = open();
  await fresh.sync({}, []);
  expect(history.day(day).map(e => e.requestId).sort()).toEqual(fresh.day(day).map(e => e.requestId).sort());
  expect(history.day(day).map(e => e.requestId)).toContain('pruned');
});
