import type { Db } from './activityDb';
import { DAY_KEY } from './activityDb';
import { RetainedRequests } from './retainedRequests';
import { inScope, normalizeScope } from '@shared/activityScope';
import { aggregatesTiming, emptyDecodeCounts, localDay } from '@shared/activityCounts';
import { decodeSample } from '@shared/decodeSpeed';
import { diffRequestSettings, type RequestSettings } from '@shared/requestSettings';
import type { DriftQuery, DriftReport, DriftDay, DriftSeries } from '@shared/drift';
import type { CanaryResult } from '@shared/canary';
import { oldestRetainedDay } from './requestPrune';
/** A week captures the version in use before the requested range. */
export const DRIFT_CHANGE_LOOKBACK_DAYS = 7;
/** Tiny result rows permit a year of comparable baselines. */
export const CANARY_RETENTION_DAYS = 365;
const CHANGE_FIELDS = [['client-version', 'clientVersion'], ['settings', 'settingsHash']] as const;
type ChangeField = typeof CHANGE_FIELDS[number][1];
type SumField = 'outputTokens' | 'thinkingTokens' | 'ttftSumMs' | 'latencySumMs' | 'decodeTokens' | 'decodeMs'
  | 'measuredDecodeTokens' | 'measuredDecodeMs';
interface MetadataRow {
  id: number;
  key: string;
  day: string;
  at: string;
  client: string | null;
  clientVersion: string | null;
  settingsHash: string | null;
}
interface Sightings { previous: string | null; seen: Set<string> }
/** Serialize the public key once per distinct series, including lookback-only observations. */
function createSeriesKey() {
  const providers = new Map<string, Map<string, Map<string | null, string>>>();
  return (provider: string, model: string, effort: string | null) => {
    let models = providers.get(provider);
    if (!models) { models = new Map(); providers.set(provider, models); }
    let efforts = models.get(model);
    if (!efforts) { efforts = new Map(); models.set(model, efforts); }
    let key = efforts.get(effort);
    if (!key) { key = JSON.stringify([provider, model, effort]); efforts.set(effort, key); }
    return key;
  };
}
const emptyDay = (day: string): DriftDay => ({
  day, replies: 0, failed: 0, observedAttempts: 0, outputTokens: 0, thinkingTokens: 0,
  thinkingKnown: 0, noThinking: 0, ttftSumMs: 0, ttftCount: 0, latencySumMs: 0, latencyCount: 0,
  ...emptyDecodeCounts(),
});
const sqliteTextOrder = (a: string | null, b: string | null): number =>
  a === b ? 0 : a === null ? -1 : b === null ? 1 : Buffer.compare(Buffer.from(a), Buffer.from(b));

function validate(q: { from: string; to: string }) {
  if ([q.from, q.to].some((day) => typeof day !== 'string' || !DAY_KEY.test(day) || !Number.isFinite(Date.parse(`${day}T12:00:00`)) || localDay(Date.parse(`${day}T12:00:00`)) !== day) || q.from > q.to) throw new Error('Invalid day range');
}
export function queryDrift(db: Db, q: DriftQuery, requests = new RetainedRequests()): DriftReport {
  validate(q);
  const days: string[] = [];
  const cursor = new Date(`${q.from}T12:00:00`);
  while (localDay(cursor.getTime()) <= q.to) { days.push(localDay(cursor.getTime())); cursor.setDate(cursor.getDate() + 1); }
  const scope = normalizeScope(q.scope);
  const cutoff = new Date(`${q.from}T12:00:00`);
  cutoff.setDate(cutoff.getDate() - DRIFT_CHANGE_LOOKBACK_DAYS);
  const dayIndices = new Map(days.map((day, index) => [day, index]));
  const seriesKey = createSeriesKey();
  const groups = new Map<string, { series: DriftSeries; firstDay: string }>();
  const metadata: MetadataRow[] = [];
  const corrections = new Map<DriftDay, Partial<Record<SumField, number>>>();
  // SQLite SUM compensates for rounding when request timings or token counts are fractional.
  const add = (stats: DriftDay, field: SumField, value: number) => {
    const previous = stats[field];
    const next = previous + value;
    let errors = corrections.get(stats);
    if (errors?.[field] !== undefined || !Number.isSafeInteger(value) || !Number.isSafeInteger(next)) {
      if (!errors) { errors = {}; corrections.set(stats, errors); }
      const error = Math.abs(previous) >= Math.abs(value) ? (previous - next) + value : (value - next) + previous;
      errors[field] = (errors[field] ?? 0) + error;
    }
    stats[field] = next;
  };
  for (const { id, day, e } of requests.read(db, localDay(cutoff.getTime()), q.to)) {
    if (!inScope(scope, e)) continue;
    const index = dayIndices.get(day);
    if (index === undefined && e.clientVersion == null && e.settingsHash == null) continue;
    const provider = e.provider, model = e.effectiveModel ?? e.model, effort = e.reasoningEffort ?? null;
    const key = seriesKey(provider, model, effort);
    if (e.clientVersion != null || e.settingsHash != null) metadata.push({
      id, day, key, at: e.at, client: e.client ?? null, clientVersion: e.clientVersion ?? null, settingsHash: e.settingsHash ?? null,
    });
    if (index === undefined) continue;
    let group = groups.get(key);
    if (!group) {
      group = { series: { key, provider, model, effort, replies: 0, days: days.map(emptyDay), changes: [] }, firstDay: day };
      groups.set(key, group);
    }
    if (day < group.firstDay) group.firstDay = day;
    const stats = group.series.days[index]!;
    // Client logs record only completed replies, so observed attempts come from the proxy.
    const observed = e.source !== 'client-log';
    if (observed) stats.observedAttempts++;
    if (e.failed) { stats.failed++; continue; }
    stats.replies++;
    group.series.replies++;
    add(stats, 'outputTokens', e.outputTokens ?? 0);
    if (e.thinkingTokens != null) {
      add(stats, 'thinkingTokens', e.thinkingTokens);
      stats.thinkingKnown++;
      if (e.thinkingTokens === 0) stats.noThinking++;
    }
    if (aggregatesTiming(e.source) && e.stream === true && e.ttftMs != null) { add(stats, 'ttftSumMs', e.ttftMs); stats.ttftCount++; }
    if (aggregatesTiming(e.source) && e.latencyMs != null) { add(stats, 'latencySumMs', e.latencyMs); stats.latencyCount++; }
    const decode = decodeSample(e);
    if (decode?.basis === 'measured') {
      add(stats, 'measuredDecodeTokens', decode.tokens);
      add(stats, 'measuredDecodeMs', decode.ms);
      stats.measuredDecodeCount++;
    } else if (decode) {
      add(stats, 'decodeTokens', decode.tokens);
      add(stats, 'decodeMs', decode.ms);
      stats.decodeCount++;
    }
  }
  for (const [stats, errors] of corrections) {
    for (const field of Object.keys(errors) as SumField[]) stats[field] += errors[field]!;
  }
  const settingsCache = new Map<string, RequestSettings | null>();
  const readSettings = db.prepare('SELECT settings FROM request_settings WHERE hash = ?');
  const settings = (hash: string | null): RequestSettings | null => {
    if (!hash) return null;
    if (!settingsCache.has(hash)) {
      const row = readSettings.get(hash) as { settings: string } | undefined;
      settingsCache.set(hash, row ? JSON.parse(row.settings) : null);
    }
    return settingsCache.get(hash)!;
  };
  metadata.sort((a, b) => a.at === b.at ? a.id - b.id : a.at < b.at ? -1 : 1);
  const timelines = new Map<DriftSeries, Map<string | null, Partial<Record<ChangeField, Sightings>>>>();
  for (const row of metadata) {
    const series = groups.get(row.key)?.series;
    if (!series) continue;
    let clients = timelines.get(series);
    if (!clients) { clients = new Map(); timelines.set(series, clients); }
    let fields = clients.get(row.client);
    if (!fields) { fields = {}; clients.set(row.client, fields); }
    for (const [kind, field] of CHANGE_FIELDS) {
      const value = row[field];
      if (value === null) continue;
      const track = fields[field] ??= { previous: null, seen: new Set() };
      const previous = track.previous;
      track.previous = value;
      // Only a first sighting is a change. Repeated values still establish the prior value.
      if (track.seen.has(value)) continue;
      track.seen.add(value);
      if (previous === null || row.day < q.from) continue;
      const next = kind === 'settings' ? settings(value) : null;
      series.changes.push({ at: row.at, day: row.day, kind, client: row.client, from: previous, to: value,
        details: next ? diffRequestSettings(settings(previous), next) : [] });
    }
  }
  // Keep version changes before settings changes at the same timestamp.
  for (const { series } of groups.values()) series.changes.sort((a, b) => a.at.localeCompare(b.at) || a.kind.localeCompare(b.kind));
  const retainedFrom = oldestRetainedDay(db);
  // Preserve the original GROUP BY order when reply counts tie.
  const series = [...groups.values()].sort((a, b) => b.series.replies - a.series.replies
    || sqliteTextOrder(a.firstDay, b.firstDay) || sqliteTextOrder(a.series.provider, b.series.provider)
    || sqliteTextOrder(a.series.model, b.series.model) || sqliteTextOrder(a.series.effort, b.series.effort)).map((group) => group.series);
  return { from: q.from, to: q.to, retainedFrom, series };
}
export function storeCanaryResults(db: Db, results: CanaryResult[]): void {
  db.transaction(() => {
    const insert = db.prepare('INSERT OR REPLACE INTO canary_results VALUES (?, ?, ?)');
    for (const r of results) insert.run(r.id, localDay(Date.parse(r.at)), JSON.stringify(r));
    pruneCanaries(db);
  })();
}
function pruneCanaries(db: Db): void {
  const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - CANARY_RETENTION_DAYS);
  db.prepare('DELETE FROM canary_results WHERE day < ?').run(localDay(cutoff.getTime()));
}
export function queryCanaryResults(db: Db, q: { from: string; to: string }): CanaryResult[] {
  validate(q);
  if (!db.readonly) pruneCanaries(db);
  return (db.prepare('SELECT result FROM canary_results WHERE day BETWEEN ? AND ? ORDER BY day, id').all(q.from, q.to) as { result: string }[]).map((r) => JSON.parse(r.result));
}
