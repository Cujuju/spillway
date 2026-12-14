import type { HistorySample } from '@shared/types';
import type { PlanAccounts } from './planAccounts';
import type { PlanHistory, PlanRequest } from './planMeasurements';

/** Compact request rows are ~130 B each; 20k fits well below the 16 MiB response cap so most reads finish in one query. */
export const PLAN_REQUEST_PAGE_CAP = 20_000;
/** Compact samples omit duplicated account digests; 5k covers ~17 days of one machine in a single query. */
export const PLAN_SAMPLE_PAGE_CAP = 5_000;
/** Distinct account maps per month across remote machines; exceeding this indicates malformed or runaway data. */
const PLAN_LINK_CAP = 1_000;
/** Bounded parallel slice reads avoid overloading ClickHouse while keeping large multi-machine history O(N). */
const PLAN_READ_CONCURRENCY = 3;
/** Safety cap on total ClickHouse queries in one Plans refresh. */
const PLAN_READ_MAX_QUERIES = 48;
/** Shrinks estimated slice widths so moderate density spikes still finish in one query per slice. */
const SLICE_SAFETY_FACTOR = 0.75;
/** Maximum sub-slices created from one dense page split. */
const PLAN_MAX_FANOUT = 8;
const AT_RANGE = 'at >= fromUnixTimestamp64Milli({from:Int64}) AND at < fromUnixTimestamp64Milli({to:Int64})';

export class PlanReadFailure extends Error {
  constructor(message: string, readonly responseExceeded = false) {
    super(message);
  }
}

export type PlanQuery = <T>(sql: string, params: Record<string, number | string>, decode: (parsed: unknown) => T) => Promise<T[]>;
interface TimedRow<T> { ms: number; value: T }
interface Slice { from: number; to: number }

function requireRow(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid row');
  return value as Record<string, unknown>;
}
function requireArray(value: unknown, length: number): unknown[] {
  if (!Array.isArray(value) || value.length !== length) throw new Error('Invalid compact row');
  return value;
}
function requireString(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid string column');
  return value;
}
function optionalNonNegNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('Invalid numeric column');
  return value;
}
function optionalFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid numeric column');
  return value;
}

function decodeAccountsMap(raw: string): PlanAccounts | null {
  if (!raw || raw === 'null' || raw === '{}') return null;
  const parsed = requireRow(JSON.parse(raw));
  const accounts: PlanAccounts = {};
  for (const [id, entry] of Object.entries(parsed)) {
    const account = requireRow(entry);
    const provider = requireString(account.provider);
    const key = account.key === null ? null : requireString(account.key);
    const authIndex = requireString(account.authIndex);
    accounts[id] = { provider, key, authIndex };
  }
  return Object.keys(accounts).length ? accounts : null;
}

function decodeWindowMap(raw: string, strict: boolean): HistorySample['used'] | undefined {
  if (!raw || raw === 'null' || raw === '{}') return undefined;
  const parsed = requireRow(JSON.parse(raw));
  const out: HistorySample['used'] = {};
  for (const [id, windows] of Object.entries(parsed)) {
    const record = requireRow(windows);
    const clean: Record<string, number> = {};
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'number' && Number.isFinite(value)) clean[key] = value;
      else if (strict) throw new Error('Invalid quota reading');
    }
    if (Object.keys(clean).length) out[id] = clean;
  }
  return Object.keys(out).length ? out : undefined;
}

function decodePlanRequest(parsed: unknown): TimedRow<PlanRequest> {
  const row = requireArray(parsed, 18);
  const sourceId = requireString(row[0]);
  const ms = Number(row[1]);
  const rawSource = requireString(row[2]);
  const at = requireString(row[3]);
  const provider = requireString(row[4]);
  const requestId = requireString(row[5]);
  const authIndex = requireString(row[6]);
  const effectiveModel = requireString(row[7]);
  const model = effectiveModel || requireString(row[8]);
  if (!Number.isFinite(Date.parse(at)) || !provider || !authIndex) throw new Error('Invalid plan request');
  const tier = requireString(row[17]);
  return {
    ms,
    value: {
      sourceId,
      source: rawSource === 'client-log' ? 'client-log' : 'proxy',
      at, provider, requestId, authIndex, model,
      costUsd: optionalNonNegNumber(row[9]),
      latencyMs: optionalFiniteNumber(row[10]),
      inputTokens: optionalNonNegNumber(row[11]),
      outputTokens: optionalNonNegNumber(row[12]),
      cachedTokens: optionalNonNegNumber(row[13]),
      cacheWriteTokens: optionalNonNegNumber(row[14]),
      cacheWrite1hTokens: optionalNonNegNumber(row[15]),
      cacheWriteLongTokens: optionalNonNegNumber(row[16]),
      tier: tier || null,
    },
  };
}

function decodePlanSample(parsed: unknown): TimedRow<PlanHistory['samples'][number]> {
  const row = requireArray(parsed, 6);
  const sourceId = requireString(row[0]);
  const ms = Number(row[1]);
  const at = requireString(row[2]);
  if (!Number.isFinite(Date.parse(at))) throw new Error('Invalid sample time');
  const used = decodeWindowMap(requireString(row[3]), true) ?? {};
  const resets = decodeWindowMap(requireString(row[4]), false);
  const observed = decodeWindowMap(requireString(row[5]), false);
  return {
    ms,
    value: {
      sourceId,
      sample: {
        at, used,
        ...(resets ? { resets } : {}),
        ...(observed ? { observed } : {}),
      },
    },
  };
}

function decodeAccountLink(parsed: unknown): { sourceId: string; accounts: PlanAccounts } | null {
  const row = requireRow(parsed);
  const sourceId = requireString(row.source_id);
  const accounts = decodeAccountsMap(requireString(row.accounts));
  return accounts ? { sourceId, accounts } : null;
}

const requestSql = (table: string, sourcePredicate: string) => `SELECT source_id, toUnixTimestamp64Milli(at) AS ms,
  JSONExtractString(record_json, 'source'),
  JSONExtractString(record_json, 'at'),
  JSONExtractString(record_json, 'provider'),
  JSONExtractString(record_json, 'requestId'),
  JSONExtractString(record_json, 'authIndex'),
  JSONExtractString(record_json, 'effectiveModel'),
  JSONExtractString(record_json, 'model'),
  JSONExtract(record_json, 'costUsd', 'Nullable(Float64)'),
  JSONExtract(record_json, 'latencyMs', 'Nullable(Float64)'),
  JSONExtract(record_json, 'inputTokens', 'Nullable(Float64)'),
  JSONExtract(record_json, 'outputTokens', 'Nullable(Float64)'),
  JSONExtract(record_json, 'cachedTokens', 'Nullable(Float64)'),
  JSONExtract(record_json, 'cacheWriteTokens', 'Nullable(Float64)'),
  JSONExtract(record_json, 'cacheWrite1hTokens', 'Nullable(Float64)'),
  JSONExtract(record_json, 'cacheWriteLongTokens', 'Nullable(Float64)'),
  JSONExtractString(record_json, 'tier')
FROM (
SELECT at, seq, source_id, record_key, record_json FROM ${table}
WHERE kind = {kind:String} AND ${AT_RANGE} AND ${sourcePredicate}
ORDER BY seq DESC LIMIT 1 BY source_id, record_key, at
)
WHERE JSONExtractString(record_json, 'authIndex') != '' AND JSONExtractString(record_json, 'provider') != '' AND JSONExtractString(record_json, 'at') != ''
ORDER BY at DESC LIMIT {limit:UInt64} FORMAT JSONCompactEachRow`;

const sampleSql = (table: string) => `SELECT source_id, toUnixTimestamp64Milli(at) AS ms,
  JSONExtractString(record_json, 'at'),
  JSONExtractRaw(record_json, 'used'),
  JSONExtractRaw(record_json, 'resets'),
  JSONExtractRaw(record_json, 'observed')
FROM (
SELECT at, seq, source_id, record_key, record_json FROM ${table}
WHERE kind = {kind:String} AND ${AT_RANGE} AND source_id != {local:String}
ORDER BY seq DESC LIMIT 1 BY source_id, record_key
)
ORDER BY at DESC LIMIT {limit:UInt64} FORMAT JSONCompactEachRow`;

const linkSql = (table: string) => `SELECT DISTINCT source_id, JSONExtractRaw(record_json, 'accounts') AS accounts FROM (
SELECT at, seq, source_id, record_key, record_json FROM ${table}
WHERE kind = {kind:String} AND ${AT_RANGE} AND source_id != {local:String}
ORDER BY seq DESC LIMIT 1 BY source_id, record_key
)
WHERE JSONHas(record_json, 'accounts')
LIMIT {limit:UInt64} FORMAT JSONEachRow`;

/** Splits a dense range into disjoint sub-intervals so ClickHouse scans each granule once instead of O(N²). */
async function readPlanRange<T>(
  from: number,
  to: number,
  cap: number,
  budget: { queries: number },
  signal: AbortSignal,
  fetchPage: (sliceFrom: number, sliceTo: number, limit: number) => Promise<TimedRow<T>[]>,
): Promise<T[]> {
  if (from >= to) return [];
  const rows: T[] = [];
  let queue: Slice[] = [{ from, to }];
  while (queue.length > 0 && !signal.aborted) {
    const batch = queue.splice(0, PLAN_READ_CONCURRENCY);
    const nextSlices: Slice[] = [];
    await Promise.all(batch.map(async (slice) => {
      if (signal.aborted) return;
      if (budget.queries >= PLAN_READ_MAX_QUERIES) throw new PlanReadFailure('ClickHouse plan read exceeded query limit');
      budget.queries += 1;
      let page: TimedRow<T>[];
      try {
        page = await fetchPage(slice.from, slice.to, cap + 1);
      } catch (error) {
        if (error instanceof PlanReadFailure && error.responseExceeded && slice.to - slice.from > 1) {
          const mid = Math.floor((slice.from + slice.to) / 2);
          nextSlices.push({ from: slice.from, to: mid }, { from: mid, to: slice.to });
          return;
        }
        throw error;
      }
      const next = page.length > cap ? page[cap]!.ms : slice.from - 1;
      if (!Number.isSafeInteger(next) || (next >= slice.to - 1 && page.length > cap)) {
        throw new PlanReadFailure('Too many simultaneous plan records');
      }
      for (const row of page) {
        if (!Number.isSafeInteger(row.ms) || row.ms < slice.from || row.ms >= slice.to) {
          throw new PlanReadFailure('Invalid plan record time');
        }
        if (row.ms > next) rows.push(row.value);
      }
      if (page.length <= cap) return;
      const tailTo = next + 1;
      const covered = Math.max(1, slice.to - tailTo);
      const remaining = tailTo - slice.from;
      const targetSlice = Math.max(1, Math.floor(covered * SLICE_SAFETY_FACTOR));
      const parts = remaining <= targetSlice ? 1 : Math.min(PLAN_MAX_FANOUT, remaining, Math.ceil(remaining / targetSlice));
      for (let i = 0; i < parts; i++) {
        const subFrom = slice.from + Math.floor((remaining * i) / parts);
        const subTo = slice.from + Math.floor((remaining * (i + 1)) / parts);
        if (subFrom < subTo) nextSlices.push({ from: subFrom, to: subTo });
      }
    }));
    queue = [...nextSlices, ...queue];
  }
  return rows;
}

/** Reads remote Plans history (and expired local requests when retention is shorter than 14 days). */
export async function readPlanHistory(
  query: PlanQuery,
  table: string,
  localSource: string,
  options: { start: number; from: number; now: number; localCutoff: number; signal: AbortSignal; requestPageCap?: number; samplePageCap?: number },
): Promise<PlanHistory> {
  const { start, from, now, localCutoff, signal } = options;
  const requestCap = options.requestPageCap ?? PLAN_REQUEST_PAGE_CAP;
  const sampleCap = options.samplePageCap ?? PLAN_SAMPLE_PAGE_CAP;
  const budget = { queries: 0 };
  const remoteRequestSql = requestSql(table, 'source_id != {local:String}');
  const localRequestSql = requestSql(table, 'source_id = {local:String}');
  const samplesQuery = sampleSql(table);
  const linksQuery = linkSql(table);
  const localExpiredTo = Math.min(localCutoff, now);

  const [remoteRequests, localRequests, samples, rawLinks] = await Promise.all([
    readPlanRange(start, now, requestCap, budget, signal, (sliceFrom, sliceTo, limit) =>
      query(remoteRequestSql, { kind: 'request', from: sliceFrom, to: sliceTo, local: localSource, limit }, decodePlanRequest)),
    localExpiredTo > from
      ? readPlanRange(from, localExpiredTo, requestCap, budget, signal, (sliceFrom, sliceTo, limit) =>
          query(localRequestSql, { kind: 'request', from: sliceFrom, to: sliceTo, local: localSource, limit }, decodePlanRequest))
      : Promise.resolve<PlanRequest[]>([]),
    readPlanRange(from, now, sampleCap, budget, signal, (sliceFrom, sliceTo, limit) =>
      query(samplesQuery, { kind: 'usage-sample', from: sliceFrom, to: sliceTo, local: localSource, limit }, decodePlanSample)),
    query(linksQuery, { kind: 'usage-sample', from: start, to: now, local: localSource, limit: PLAN_LINK_CAP + 1 }, decodeAccountLink),
  ]);

  if (rawLinks.length > PLAN_LINK_CAP) throw new PlanReadFailure('Too many remote account mappings');
  const accountLinks = rawLinks.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  const requests = localRequests.length ? [...remoteRequests, ...localRequests] : remoteRequests;
  return { localSource, from, requests, samples, accountLinks };
}
