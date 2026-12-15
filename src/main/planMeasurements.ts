import { localDay } from '@shared/activityCounts';
import type { OlderRead } from '@shared/activityOlder';
import type { PlanMeasurements } from '@shared/planValue';
import type { HistorySample } from '@shared/types';
import type { Db } from './activityDb';
import { connectionStatements } from './connectionStatements';
import type { PlanAccounts } from './planAccounts';
import type { SpendEvent } from './quotaSpend';
import { estimateQuotaWindows, type QuotaContext, type QuotaCredentialContext } from './quotaValue';
import { oldestRetainedDay } from './requestPrune';
import { decodeSpend } from './retainedSpend';
import { identityKey } from './usageLedger';

export type PlanRequest = Parameters<typeof decodeSpend>[0] & { requestId: string; source: 'proxy' | 'client-log'; sourceId: string };
export interface PlanHistory {
  localSource: string;
  from: number;
  samples: { sourceId: string; sample: HistorySample }[];
  requests: PlanRequest[];
  /** Distinct remote account maps across the projection window, avoiding repeated SHA-256 digests on every sample. */
  accountLinks?: { sourceId: string; accounts: PlanAccounts }[];
}

type Match = QuotaCredentialContext | 'unrelated' | null;

const statementsFor = connectionStatements({
  identities: `SELECT key, provider, matched, json_extract(event, '$.authIndex') AS authIndex
    FROM usage_identities WHERE key IN (SELECT value FROM json_each(?))`,
});

const sourceKey = (source: string, provider: string, id: string) => JSON.stringify([source, provider, id]);

/** A source can change accounts at a path. An ambiguous mapping must never transfer spend to another account. */
export function links(history: PlanHistory, accounts: PlanAccounts, credentials: QuotaCredentialContext[]) {
  const byKey = new Map(credentials.flatMap(c => accounts[c.id]?.key ? [[accounts[c.id]!.key, c] as const] : []));
  const bySourceAuth = new Map<string, Map<string, Match>>();
  const bySourceId = new Map<string, Map<string, Match>>();
  const bind = (outer: Map<string, Map<string, Match>>, source: string, innerKey: string, c: Match) => {
    let map = outer.get(source);
    if (!map) { map = new Map(); outer.set(source, map); }
    map.set(innerKey, map.has(innerKey) && map.get(innerKey) !== c ? null : c);
  };
  const apply = (sourceId: string, map: PlanAccounts | undefined) => {
    if (!map) return;
    for (const [id, entry] of Object.entries(map)) {
      const c = entry.key ? byKey.get(entry.key) : undefined;
      const match: Match = c?.provider === entry.provider ? c : 'unrelated';
      bind(bySourceAuth, sourceId, sourceKey('', entry.provider, entry.authIndex), match);
      bind(bySourceId, sourceId, id, match);
    }
  };
  for (const { sourceId, accounts: remoteAccounts } of history.accountLinks ?? []) apply(sourceId, remoteAccounts);
  for (const { sourceId, sample } of history.samples) apply(sourceId, sample.accounts);
  return { bySourceAuth, bySourceId };
}

/** Merge readings onto a single timeline. A remote poll never contributes a second copy of the same quota movement. */
export function mergedSamples(context: QuotaContext, history: PlanHistory, mapping: ReturnType<typeof links>): HistorySample[] {
  if (!history.samples.length) return context.samples;
  const samples = [...context.samples];
  for (const { sourceId, sample } of history.samples) {
    if (Date.parse(sample.at) < history.from) continue;
    const byId = mapping.bySourceId.get(sourceId);
    if (!byId) continue;
    const used: HistorySample['used'] = {}, resets: HistorySample['used'] = {}, observed: HistorySample['used'] = {};
    for (const [id, windows] of Object.entries(sample.used)) {
      const c = byId.get(id);
      if (!c || c === 'unrelated') continue;
      used[c.id] = windows;
      if (sample.resets?.[id]) resets[c.id] = sample.resets[id];
      if (sample.observed?.[id]) observed[c.id] = sample.observed[id];
    }
    if (Object.keys(used).length) samples.push({ at: sample.at, used, resets, observed });
  }
  return samples;
}

/** Runs in one writer transaction. Exported copies of retained requests and transferred history count once. */
export function planMeasurements(db: Db, context: QuotaContext, accounts: PlanAccounts, history: OlderRead<PlanHistory>): PlanMeasurements {
  const remote = new Map<string, SpendEvent[]>();
  const remoteSpend: { day: string; authIndex: string; costUsd: number }[] = [];
  const retained = oldestRetainedDay(db);
  let source: PlanMeasurements['source'] = history.state;
  let samples = context.samples;
  if (history.state === 'ok') {
    const mapping = links(history, accounts, context.credentials);
    samples = mergedSamples(context, history, mapping);
    const known = new Map(context.credentials.map(c => [sourceKey('', c.provider, c.authIndex), c]));
    // Cache resolved (sourceId, provider, authIndex) triples so large request histories avoid per-row key allocations.
    const resolvedCache = new Map<string, Map<string, Map<string, Match | undefined>>>();
    const resolveAccount = (sourceId: string, provider: string, authIndex: string): Match | undefined => {
      let byProvider = resolvedCache.get(sourceId);
      if (!byProvider) { byProvider = new Map(); resolvedCache.set(sourceId, byProvider); }
      let byAuth = byProvider.get(provider);
      if (!byAuth) { byAuth = new Map(); byProvider.set(provider, byAuth); }
      if (byAuth.has(authIndex)) return byAuth.get(authIndex);
      const pairKey = sourceKey('', provider, authIndex);
      const sourceMap = mapping.bySourceAuth.get(sourceId);
      const match = sourceMap?.has(pairKey) ? sourceMap.get(pairKey) : known.get(pairKey);
      byAuth.set(authIndex, match);
      return match;
    };
    const requests = new Map<string, { request: PlanRequest; authIndex: string }>();
    for (const r of history.requests) {
      if (!r.provider || !r.authIndex || !r.at) continue;
      const c = resolveAccount(r.sourceId, r.provider, r.authIndex);
      if (c === 'unrelated') continue;
      if (!c) { source = 'partial'; continue; }
      const authIndex = c.authIndex;
      const id = identityKey({ source: r.source, requestId: r.requestId, at: r.at, authIndex });
      if (!requests.has(id) || history.localSource === r.sourceId) requests.set(id, { request: r, authIndex });
    }
    // Only remote-source identities need local deduplication; local-source rows are already counted in local totals.
    const remoteKeys: string[] = [];
    for (const [id, { request: r }] of requests) {
      if (r.sourceId !== history.localSource) remoteKeys.push(id);
    }
    const local = new Set<string>();
    if (remoteKeys.length > 0) {
      const matches = statementsFor(db).identities.all(JSON.stringify(remoteKeys)) as { key: string; provider: string; matched: number; authIndex: string | null }[];
      for (const row of matches) {
        if (row.matched || row.authIndex === requests.get(row.key)?.authIndex
          || (row.authIndex && known.has(sourceKey('', row.provider, row.authIndex)))) local.add(row.key);
      }
    }
    const dailyByAuth = new Map<string, Map<string, { day: string; authIndex: string; costUsd: number }>>();
    for (const [id, { request: r, authIndex }] of requests) {
      const row = decodeSpend(r);
      if (!row) continue;
      const { event } = row;
      const day = localDay(event.atMs);
      const alreadyCounted = history.localSource === r.sourceId || local.has(id);
      if (alreadyCounted && retained !== null && day >= retained) continue;
      if (event.atMs >= history.from) {
        const events = remote.get(authIndex);
        if (events) events.push(event); else remote.set(authIndex, [event]);
      }
      if (alreadyCounted || event.costUsd === null) continue;
      let byDay = dailyByAuth.get(authIndex);
      if (!byDay) { byDay = new Map(); dailyByAuth.set(authIndex, byDay); }
      let total = byDay.get(day);
      if (!total) { total = { day, authIndex, costUsd: 0 }; byDay.set(day, total); remoteSpend.push(total); }
      total.costUsd += event.costUsd;
    }
  }
  const fromMs = history.state === 'ok' ? history.from : undefined;
  const summaries = estimateQuotaWindows(db, { ...context, samples }, { remote, fromMs });
  return { summaries, source, remoteSpend };
}
