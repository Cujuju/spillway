import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { localDay } from '@shared/activityCounts';
import { OLDER_DAYS_WINDOW } from '@shared/activityOlder';
import { EVERY_REQUEST, inScope, type ActivityScope } from '@shared/activityScope';
import { tokenCost } from '@shared/modelPrices';
import { WEEK_MS } from '@shared/quotaValue';
import { DEFAULT_CLICKHOUSE_CONFIG } from '@shared/clickhouse';
import { ACTIVITY_PAGE_SIZE, type ActivityEvent } from '@shared/types';
import { startDemoClickHouse, type DemoClickHouseRow } from '../../scripts/demo/clickhouse.mts';
import { ActivityLog, oldestKeptDay } from './activityStore';
import { credentialIdHash, planAccounts } from './planAccounts';
import { parseActivityEvent } from './sse';

const mock = vi.hoisted(() => ({ log: null as ActivityLog | null }));
vi.mock('./activityService', () => ({ activityLog: { call: async (method: 'clickhouseStatus' | 'activityOlderBoundaries') => mock.log![method]() } }));
vi.mock('./settingsStore', () => ({ getSecrets: () => ({}) }));

const RETENTION_DAYS = 7;
let dir: string;
let fake: Awaited<ReturnType<typeof startDemoClickHouse>>;
let service: typeof import('./clickhouseService');
const reader = () => service.clickhouseActivityReader;
beforeEach(async () => {
  vi.resetModules();
  dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-ch-read-'));
  mock.log = new ActivityLog({ activityDb: path.join(dir, 'activity.db'), legacyActivityDir: path.join(dir, 'legacy'), databaseKey: randomBytes(32).toString('hex'), retentionDays: RETENTION_DAYS });
  fake = await startDemoClickHouse();
  service = await import('./clickhouseService');
});
afterEach(async () => {
  await service.cancelClickHouse(true);
  await fake.close();
  mock.log?.close();
  rmSync(dir, { recursive: true, force: true });
});

const cutoff = () => oldestKeptDay(Date.now(), RETENTION_DAYS);
function start(daysBeforeCutoff = 0): number {
  const date = new Date(`${cutoff()}T00:00:00`);
  date.setDate(date.getDate() - daysBeforeCutoff);
  return date.getTime();
}
const instant = (at: number) => new Date(at).toISOString();
function enable() {
  mock.log!.clickhouseConfigure({ ...DEFAULT_CLICKHOUSE_CONFIG, enabled: true, endpoint: fake.endpoint });
}
function event(at: number, requestId: string, overrides?: Partial<ActivityEvent>): ActivityEvent {
  return { ...parseActivityEvent(JSON.stringify({ at: instant(at), request_id: requestId, provider: 'codex', model: 'gpt-6.1-sol' }))!, ...overrides };
}
function fact(kind: string, at: number, seq: number, record: unknown, key = String(seq), source_id = 'first-source'): DemoClickHouseRow {
  return { kind, at: instant(at), seq, source_id, record_key: key, record_json: JSON.stringify(record) };
}
function total(at: number, seq: number, requests: number, key = String(seq)): DemoClickHouseRow {
  return fact('total', at, seq, { key, total: { day: localDay(at), start: at, provider: 'codex', model: 'gpt-6.1-sol', authIndex: null, requests } }, key);
}
const pageOf = (day: string) => ({ day, scope: EVERY_REQUEST, failedOnly: false, offset: 0, whole: false });

it('reads other machines and only pre-retention local requests for Plans, keeping the latest export', async () => {
  const now = Date.now();
  expect(await reader().plans(now)).toEqual({ state: 'off' });
  enable();
  const { sourceId } = mock.log!.activityOlderBoundaries();
  const earlier = start(1), recent = start() + 1;
  fake.addRows([
    fact('request', earlier, 1, event(earlier, 'expired', { authIndex: 'acct' }), '1', sourceId),
    fact('request', recent, 2, event(recent, 'retained', { authIndex: 'acct' }), '2', sourceId),
    fact('request', recent, 3, event(recent, 'old', { authIndex: 'acct' }), '2'),
    fact('request', recent, 4, event(recent, 'new', { authIndex: 'acct' }), '2'),
    fact('request', recent, 5, event(recent, 'unattributed', { authIndex: null }), '3'),
    fact('usage-sample', recent, 6, { at: instant(recent), used: {}, resets: { a: { seven_day: null } } }),
    fact('usage-sample', recent, 7, { at: instant(recent), used: {} }, '7', sourceId),
  ]);
  const result = await reader().plans(now);
  expect(result).toMatchObject({ state: 'ok', localSource: sourceId, requests: [{ requestId: 'new' }, { requestId: 'expired' }],
    samples: [{ sourceId: 'first-source' }] });
  expect(await reader().plans(now)).toEqual(result);
  expect(fake.requests).toHaveLength(5);
  expect(fake.requests.every(r => r.sql.startsWith('SELECT'))).toBe(true);
});

it('skips querying the local source when local retention covers the 14-day quota window', async () => {
  await mock.log!.setRetention(35);
  enable();
  const now = Date.now();
  const result = await reader().plans(now);
  expect(result).toMatchObject({ state: 'ok', requests: [], samples: [] });
  expect(fake.requests).toHaveLength(4);
  expect(fake.requests.every(r => r.sql.includes('source_id != {local:String}'))).toBe(true);
});

it('splits dense Plans ranges into disjoint slices without dropping or duplicating tied timestamps', async () => {
  enable();
  const now = Date.now();
  const base = now - 6 * 3_600_000;
  const rows: DemoClickHouseRow[] = [];
  for (let i = 0; i < 12; i++) {
    // Include pairs with identical timestamps to verify tie preservation across slice boundaries.
    const at = base + Math.floor(i / 2) * 30 * 60_000;
    rows.push(fact('request', at, i + 1, event(at, `req-${i}`, { authIndex: 'acct' }), `req-${i}`));
  }
  for (let i = 0; i < 6; i++) {
    const at = base + i * 40 * 60_000;
    rows.push(fact('usage-sample', at, 100 + i, { at: instant(at), used: { laptop: { secondary: i * 5 } } }, `s-${i}`));
  }
  fake.addRows(rows);
  const result = await reader().plans(now, 'full', { request: 3, sample: 2 });
  if (result.state !== 'ok') throw new Error(`Expected ok, got ${result.state}`);
  expect(result.requests.map(r => r.requestId).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `req-${i}`).sort());
  expect(result.samples).toHaveLength(6);
});

it('returns pending immediately in fast mode, shares the in-flight fetch with full mode, and supports refresh', async () => {
  enable();
  const now = Date.now();
  const recent = start() + 10;
  fake.addRows([fact('request', recent, 1, event(recent, 'remote-1', { authIndex: 'acct' }), '1')]);
  fake.behavior.delayMs = 40;
  const fast = await reader().plans(now, 'fast');
  expect(fast).toEqual({ state: 'pending' });
  const full = await reader().plans(now, 'full');
  expect(full).toMatchObject({ state: 'ok', requests: [{ requestId: 'remote-1' }] });
  const countAfterFirst = fake.requests.length;
  // Warm cache answers fast mode synchronously with no extra ClickHouse queries.
  expect(await reader().plans(now, 'fast')).toEqual(full);
  expect(fake.requests).toHaveLength(countAfterFirst);
  // Explicit refresh bypasses the warm cache.
  fake.behavior.delayMs = 0;
  fake.addRows([fact('request', recent + 10, 2, event(recent + 10, 'remote-2', { authIndex: 'acct' }), '2')]);
  const refreshed = await reader().plans(now, 'refresh');
  expect(refreshed).toMatchObject({ state: 'ok' });
  if (refreshed.state === 'ok') expect(refreshed.requests).toHaveLength(2);
});

it('hands off an immediate fast-mode failure to full mode without hitting an offline server twice', async () => {
  enable();
  fake.behavior.status = 500;
  const now = Date.now();
  // Counted at the client: queries aborted by the first failure can still reach the server later.
  const queries = vi.spyOn(globalThis, 'fetch');
  try {
    expect(await reader().plans(now, 'fast')).toEqual({ state: 'pending' });
    await vi.waitFor(() => expect(reader()['planCache']?.error).toBeDefined(), { timeout: 10_000 });
    expect(fake.requests.length).toBeGreaterThan(0);
    const queriesAfterFast = queries.mock.calls.length;
    expect(await reader().plans(now, 'full')).toMatchObject({ state: 'unavailable' });
    expect(queries).toHaveBeenCalledTimes(queriesAfterFast);
  } finally { queries.mockRestore(); }
});

it('subdivides dense sub-hour tails linearly without quadratic rescanning', async () => {
  enable();
  const now = Date.now();
  const base = now - 30 * 60_000;
  // 40 requests packed into a 20-minute window with page cap 4: quadratic scanning would need ~10 overlapping scans.
  fake.addRows(Array.from({ length: 40 }, (_, i) => {
    const at = base + i * 30_000;
    return fact('request', at, i + 1, event(at, `dense-${i}`, { authIndex: 'acct' }), `dense-${i}`);
  }));
  const result = await reader().plans(now, 'full', { request: 4, sample: 4 });
  if (result.state !== 'ok') throw new Error(`Expected ok, got ${result.state}`);
  expect(result.requests).toHaveLength(40);
  const requestQueries = fake.requests.filter(r => r.sql.includes("JSONExtractString(record_json, 'source')"));
  // Verify the sub-hour tail split into disjoint windows instead of monotonically shrinking from the same start.
  const froms = new Set(requestQueries.map(r => new URL(r.url, fake.endpoint).searchParams.get('param_from')));
  expect(froms.size).toBeGreaterThan(2);
});

it('keeps valid remote requests when an exported failed request has an empty model', async () => {
  enable();
  const now = Date.now();
  const at = start() + 100;
  fake.addRows([
    fact('request', at, 1, event(at, 'failed-no-model', { authIndex: 'acct', model: '', failed: true }), '1'),
    fact('request', at + 10, 2, event(at + 10, 'good-req', { authIndex: 'acct' }), '2'),
  ]);
  const result = await reader().plans(now);
  if (result.state !== 'ok') throw new Error(`Expected ok, got ${result.state}`);
  expect(result.requests.map(r => r.requestId)).toEqual(['good-req', 'failed-no-model']);
});

it('aborts sibling slice reads immediately when another branch fails', async () => {
  enable();
  const now = Date.now();
  const base = now - 4 * 3_600_000;
  // Many samples force multi-slice paging while an invalid request row causes the request branch to fail on page 1.
  fake.addRows([
    fact('request', base + 10, 1, { ...event(base + 10, 'bad', { authIndex: 'acct' }), costUsd: -1 }, 'bad'),
    ...Array.from({ length: 20 }, (_, i) => fact('usage-sample', base + i * 60_000, 10 + i, {
      at: instant(base + i * 60_000), used: { laptop: { secondary: i } },
    }, `s-${i}`)),
  ]);
  fake.behavior.delayMs = 20;
  const result = await reader().plans(now, 'full', { request: 4, sample: 2 });
  expect(result).toMatchObject({ state: 'unavailable' });
  const afterFailure = fake.requests.length;
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(fake.requests).toHaveLength(afterFailure);
});

it('prices token counts from two devices against one quota change without adding transferred requests twice', async () => {
  enable();
  const now = Date.now(), from = now - 60_000;
  const account = { provider: 'codex', id: 'desktop', email: 'person@example.org', authIndex: 'desktop-auth' };
  const other = { ...account, id: 'laptop', authIndex: 'laptop-auth' };
  const model = 'gpt-5.4';
  const tokens = { inputTokens: 10000, outputTokens: 5000, cachedTokens: 1000, cacheWriteTokens: 0 };
  const one = event(from + 10, 'one', { authIndex: account.authIndex, effectiveModel: model, ...tokens });
  const two = event(from + 20, 'two', { authIndex: other.authIndex, effectiveModel: model, ...tokens });
  mock.log!.append(one);
  const sample = { at: instant(from), used: { laptop: { secondary: 20 } }, accounts: planAccounts([other]) };
  fake.addRows([fact('usage-sample', from, 1, sample), fact('request', from + 10, 2, one), fact('request', from + 20, 3, two)]);
  const history = await reader().plans(now);
  const result = mock.log!.planMeasurements({
    credentials: [{ ...account, planLabel: 'Pro', windows: [{ key: 'secondary', durationMs: WEEK_MS, scoped: false }] }],
    samples: [{ at: instant(now), used: { desktop: { secondary: 30 } } }],
  }, planAccounts([account]), history);
  const price = tokenCost('codex', model, one.at, tokens)!.usd;
  expect(price).toBeGreaterThan(0);
  expect(result.summaries[0]!.estimate.usdPerFull).toBeCloseTo(2 * price * 100 / 10);
  expect(result.remoteSpend).toMatchObject([{ authIndex: account.authIndex, costUsd: price }]);
});

it('uses early-month login links for the projection only when the remote machine has gone offline', async () => {
  enable();
  const now = new Date(2026, 10, 25).getTime(), start = new Date(2026, 10, 5).getTime();
  const account = { provider: 'codex', id: 'desktop', email: 'person@example.org', authIndex: 'desk' };
  const links = planAccounts([{ ...account, id: 'laptop', authIndex: 'mobile' }]);
  const reading = (time: number, used: number) => ({ at: instant(time), accounts: links, used: { laptop: { secondary: used } } });
  fake.addRows([
    fact('usage-sample', start, 1, reading(start, 10)),
    fact('request', start + 1, 2, { ...event(start + 1, 'early', { authIndex: 'mobile' }), costUsd: 5 }),
    fact('usage-sample', start + 2, 3, reading(start + 2, 20)),
  ]);
  const result = mock.log!.planMeasurements({
    credentials: [{ ...account, planLabel: 'Pro', windows: [{ key: 'secondary', durationMs: WEEK_MS, scoped: false }] }], samples: [],
  }, planAccounts([account]), await reader().plans(now));
  expect(result).toMatchObject({ source: 'ok', summaries: [], remoteSpend: [{ authIndex: 'desk', costUsd: 5 }] });
});

it('matches remote requests and legacy usage samples through earlier durable account-link records and stamped accountKey', async () => {
  enable();
  const now = new Date(2026, 10, 25).getTime();
  const earlierMonth = new Date(2026, 9, 10).getTime();
  const recent = now - 60_000;
  const account = { provider: 'codex', id: 'desktop', email: 'person@example.org', authIndex: 'desk' };
  const remoteLink = planAccounts([{ ...account, id: 'laptop', authIndex: 'mobile' }])['laptop']!;
  fake.addRows([
    fact('account-link', earlierMonth, 1, { provider: 'codex', authIndex: 'mobile', credentialIdHash: credentialIdHash('laptop'), accountKey: remoteLink.key }, '["codex","mobile"]'),
    fact('usage-sample', recent - 30_000, 2, { at: instant(recent - 30_000), used: { laptop: { secondary: 10 } } }, 's1'),
    fact('usage-sample', recent, 3, { at: instant(recent), used: { laptop: { secondary: 20 } } }, 's2'),
    { ...fact('request', recent - 15_000, 4, { ...event(recent - 15_000, 'via-link', { authIndex: 'mobile' }), costUsd: 10 }, 'r1'), source_label: 'Work Mac' },
    { ...fact('request', recent - 10_000, 5, { ...event(recent - 10_000, 'via-stamp', { authIndex: 'stamped-only', accountKey: remoteLink.key! }), costUsd: 5 }, 'r2'), source_label: 'Work Mac' },
  ]);
  const history = await reader().plans(now);
  expect(history).toMatchObject({ state: 'ok' });
  if (history.state === 'ok') {
    expect(history.requests.find((r) => r.requestId === 'via-link')?.sourceLabel).toBe('Work Mac');
    expect(history.requests.find((r) => r.requestId === 'via-stamp')?.accountKey).toBe(remoteLink.key);
  }
  const result = mock.log!.planMeasurements({
    credentials: [{ ...account, planLabel: 'Pro', windows: [{ key: 'secondary', durationMs: WEEK_MS, scoped: false }] }],
    samples: [],
  }, planAccounts([account]), history);
  expect(result).toMatchObject({ source: 'ok', unmatched: [], remoteSpend: [{ authIndex: 'desk', costUsd: 15 }] });
  expect(result.summaries[0]!.estimate).toMatchObject({ usdPerFull: 150, observedUsd: 15, observedPercent: 10 });
});

it('reads expired local requests earlier in the month than the 14-day quota cutoff', async () => {
  await mock.log!.setRetention(14);
  enable();
  const { sourceId } = mock.log!.activityOlderBoundaries();
  const now = new Date(2026, 10, 25, 12, 0, 0).getTime();
  const earlyMonth = new Date(2026, 10, 3, 12, 0, 0).getTime();
  fake.addRows([
    fact('request', earlyMonth, 1, { ...event(earlyMonth, 'early-local', { authIndex: 'old-local' }), costUsd: 17 }, 'e1', sourceId),
  ]);
  const history = await reader().plans(now);
  expect(history).toMatchObject({ state: 'ok', requests: [expect.objectContaining({ requestId: 'early-local', sourceId })] });
});

it('leaves the destination untouched when export is off or a query is malformed', async () => {
  mock.log!.clickhouseConfigure({ ...DEFAULT_CLICKHOUSE_CONFIG, endpoint: fake.endpoint });
  expect(await reader().buckets({ from: 0, to: start() })).toEqual({ state: 'off' });
  expect(await reader().days({ before: null, scope: EVERY_REQUEST })).toEqual({ state: 'off' });
  expect(await reader().page(pageOf(localDay(start(1))))).toEqual({ state: 'off' });
  enable();
  expect(await reader().buckets({ from: -1, to: Infinity })).toEqual({ state: 'ok', buckets: [], truncated: false });
  expect(await reader().days({ before: '2026-02-30' })).toEqual({ state: 'ok', days: [], from: '', earlier: false });
  expect(await reader().page({ ...pageOf(localDay(start(1))), offset: 0.5 })).toEqual({ state: 'ok', events: [], more: false, truncated: false });
  expect(fake.requests).toEqual([]);
});

it('returns status-only unavailability for HTTP, disconnect and malformed response failures', async () => {
  enable();
  const query = () => reader().buckets({ from: 0, to: start() });
  fake.behavior.status = 500;
  fake.behavior.body = 'synthetic server response';
  expect(await query()).toEqual({ state: 'unavailable', error: 'ClickHouse HTTP 500 (server or schema failure)' });
  fake.behavior.status = 200;
  expect(await query()).toEqual({ state: 'unavailable', error: 'ClickHouse read returned an unexpected response' });
  fake.behavior.disconnect = true;
  expect(await query()).toEqual({ state: 'unavailable', error: 'ClickHouse connection failed or timed out; check endpoint, TLS and network' });
});

it('uses inclusive span endpoints and excludes the first local total day', async () => {
  enable();
  const from = start(2), boundary = start(1);
  const next = total(from, 2, 9, 'updated-total');
  fake.addRows([total(from - 1, 1, 11), total(from, 1, 2, 'updated-total'), next, next, total(boundary, 3, 13)]);
  expect(await reader().buckets({ from, to: from })).toMatchObject({ state: 'ok', truncated: false,
    buckets: [{ start: from, requests: 9, client: null, source: 'proxy', detailRequests: 0, wholeDay: false }] });
  mock.log!.append(event(boundary + 1, 'local-total'));
  expect(await reader().buckets({ from, to: boundary })).toMatchObject({ state: 'ok', buckets: [{ start: from, requests: 9 }] });
  const count = fake.requests.length;
  expect(await reader().buckets({ from: boundary, to: boundary })).toEqual({ state: 'ok', buckets: [], truncated: false });
  expect(fake.requests).toHaveLength(count);
});

it('groups local days after dedupe and applies the same scope as request pages', async () => {
  enable();
  const at = start(1), day = localDay(at);
  const scope: ActivityScope = { source: 'proxy', accounts: ['', "scope-value'"], clients: ['example-app'], efforts: ['high'] };
  const match = event(at, 'match', { authIndex: "scope-value'", client: 'example-app', reasoningEffort: 'high', failed: true });
  const events = [match, { ...match, requestId: 'missing-account', authIndex: null, failed: false },
    { ...match, requestId: 'client-log', source: 'client-log' as const }, { ...match, requestId: 'other-client', client: 'other-app' },
    { ...match, requestId: 'other-effort', reasoningEffort: 'low' }, { ...match, requestId: 'other-account', authIndex: 'another' }];
  const latest = fact('request', at, 2, match, 'updated');
  const earlier = start(OLDER_DAYS_WINDOW + 1);
  fake.addRows([
    fact('request', at, 1, { ...match, failed: false, requestId: 'superseded' }, 'updated'),
    latest, latest, ...events.slice(1).map((row, i) => fact('request', at, i + 3, row, i === 0 ? 'updated' : row.requestId, 'second-source')),
    fact('request', start(), 101, event(start(), 'at-cutoff')),
    fact('request', start() + 1, 102, event(start() + 1, 'after-cutoff')),
    fact('request', earlier, 103, event(earlier, 'before-window')),
  ]);
  const scoped = events.filter((row) => inScope(scope, row));
  expect(await reader().days({ before: localDay(start(-1)), scope })).toEqual({
    state: 'ok', from: localDay(start(OLDER_DAYS_WINDOW)), earlier: true, days: [
      { day, requests: scoped.length, failed: scoped.filter((row) => row.failed).length, newestId: 0, costUsd: 0, unpricedRequests: 0 },
    ],
  });
  expect(await reader().page({ ...pageOf(day), scope, failedOnly: true })).toMatchObject({
    state: 'ok', events: scoped.filter((row) => row.failed).map(({ requestId }) => ({ requestId })), more: false, truncated: false,
  });
  expect(await reader().days({ before: localDay(start(OLDER_DAYS_WINDOW)), scope: EVERY_REQUEST })).toMatchObject({
    state: 'ok', earlier: false, days: [{ day: localDay(earlier), requests: 1 }],
  });
  const count = fake.requests.length;
  expect(await reader().page(pageOf(cutoff()))).toEqual({ state: 'ok', events: [], more: false, truncated: false });
  expect(fake.requests).toHaveLength(count);
  for (const { sql, url } of fake.requests) {
    expect(sql).toMatch(/^SELECT /);
    expect(sql).not.toMatch(/scope-value|example-app|\b(SETTINGS|FINAL)\b|SELECT \*/);
    const params = new URL(url, fake.endpoint).searchParams;
    expect(params.get('param_kind')).toBe('request');
    expect(params.has('param_from') && params.has('param_to') && params.has('param_limit')).toBe(true);
    expect([...params.keys()].every((key) => key.startsWith('param_'))).toBe(true);
  }
});

it('pages newest first with stable negative ordinals and caps whole-day reads', async () => {
  enable();
  const at = start(1), onePagePlusOne = ACTIVITY_PAGE_SIZE + 1;
  const generated = Array.from({ length: onePagePlusOne }, (_, i) => fact('request', at, i + 1, event(at, `request-${i + 1}`)));
  fake.addRows(generated);
  const query = pageOf(localDay(at));
  const first = await reader().page(query), next = await reader().page({ ...query, offset: ACTIVITY_PAGE_SIZE });
  expect(first).toMatchObject({ state: 'ok', more: true, truncated: false });
  expect(next).toMatchObject({ state: 'ok', more: false, truncated: false, events: [{ id: -onePagePlusOne, requestId: 'request-1' }] });
  if (first.state !== 'ok' || next.state !== 'ok') throw new Error('Expected request pages');
  expect(first.events).toHaveLength(ACTIVITY_PAGE_SIZE);
  expect(first.events[0]).toMatchObject({ id: -1, requestId: `request-${onePagePlusOne}` });
  const all = [...first.events, ...next.events];
  expect(new Set(all.map((row) => row.id)).size).toBe(onePagePlusOne);
  expect(await reader().page({ ...query, offset: 1, whole: true })).toEqual({ state: 'ok', more: false, truncated: false, events: all });
  const limit = Number(new URL(fake.requests.at(-1)!.url, fake.endpoint).searchParams.get('param_limit'));
  fake.addRows(Array.from({ length: limit - generated.length }, (_, i) => {
    const seq = generated.length + i + 1;
    return fact('request', at + 1, seq, event(at + 1, `extra-${seq}`));
  }));
  const capped = await reader().page({ ...query, whole: true });
  expect(capped).toMatchObject({ state: 'ok', more: false, truncated: true });
  if (capped.state !== 'ok') throw new Error('Expected capped request page');
  expect(capped.events).toHaveLength(limit - 1);
});

it('keeps reused keys apart, reads exported timestamps as UTC and skips a day still stored locally', async () => {
  enable();
  const at = start(2), day = localDay(at);
  // The exporter writes DateTime64 text without a zone suffix.
  const wire = (ms: number) => instant(ms).replace('T', ' ').slice(0, -1);
  fake.addRows([
    { ...fact('request', at, 1, event(at, 'before-clear'), 'reused'), at: wire(at) },
    { ...fact('request', at + 1, 2, event(at + 1, 'after-clear'), 'reused'), at: wire(at + 1) },
  ]);
  expect(await reader().page(pageOf(day))).toMatchObject({ state: 'ok', events: [{ requestId: 'after-clear' }, { requestId: 'before-clear' }] });
  // Advance past retention without another write or prune.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(at + 2);
  try { mock.log!.append(event(at + 2, 'not-yet-pruned')); }
  finally { clock.mockRestore(); }
  const count = fake.requests.length;
  expect(await reader().page(pageOf(day))).toEqual({ state: 'ok', events: [], more: false, truncated: false });
  expect(fake.requests).toHaveLength(count);
});
