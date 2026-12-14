import { localDay } from '@shared/activityCounts';
import type { OlderRead } from '@shared/activityOlder';
import type { PlanMeasurements } from '@shared/planValue';
import type { HistorySample } from '@shared/types';
import type { Db } from './activityDb';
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
}

const sourceKey = (source: string, provider: string, id: string) => JSON.stringify([source, provider, id]);

/** A source can change accounts at a path. An ambiguous mapping must never transfer spend to another account. */
function links(history: PlanHistory, accounts: PlanAccounts, credentials: QuotaCredentialContext[]) {
  const byKey = new Map(credentials.flatMap(c => accounts[c.id]?.key ? [[accounts[c.id]!.key, c] as const] : []));
  type Match = QuotaCredentialContext | 'unrelated' | null;
  const links = new Map<string, Match>();
  const bind = (key: string, c: Match) => {
    links.set(key, links.has(key) && links.get(key) !== c ? null : c);
  };
  for (const { sourceId, sample } of history.samples) {
    for (const [id, entry] of Object.entries(sample.accounts ?? {})) {
      const c = entry.key ? byKey.get(entry.key) : undefined;
      const match = c?.provider === entry.provider ? c : 'unrelated';
      bind(sourceKey(sourceId, entry.provider, entry.authIndex), match);
      bind(sourceKey(sourceId, '', id), match);
    }
  }
  return links;
}

/** Merge readings onto a single timeline. A remote poll never contributes a second copy of the same quota movement. */
function mergedSamples(context: QuotaContext, history: PlanHistory, mapping: ReturnType<typeof links>): HistorySample[] {
  const samples = [...context.samples];
  for (const { sourceId, sample } of history.samples) {
    if (Date.parse(sample.at) < history.from) continue;
    const used: HistorySample['used'] = {}, resets: HistorySample['used'] = {}, observed: HistorySample['used'] = {};
    for (const [id, windows] of Object.entries(sample.used)) {
      const c = mapping.get(sourceKey(sourceId, '', id));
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
  const daily = new Map<string, { day: string; authIndex: string; costUsd: number }>();
  const retained = oldestRetainedDay(db);
  let source: PlanMeasurements['source'] = history.state;
  let samples = context.samples;
  if (history.state === 'ok') {
    const mapping = links(history, accounts, context.credentials);
    samples = mergedSamples(context, history, mapping);
    const known = new Map(context.credentials.map(c => [sourceKey('', c.provider, c.authIndex), c]));
    const requests = new Map<string, { request: PlanRequest; authIndex: string }>();
    for (const r of history.requests) {
      if (!r.provider || !r.authIndex || !r.at) continue;
      const key = sourceKey(r.sourceId, r.provider, r.authIndex);
      const c = mapping.has(key) ? mapping.get(key) : known.get(sourceKey('', r.provider, r.authIndex));
      if (c === 'unrelated') continue;
      if (!c) { source = 'partial'; continue; }
      const authIndex = c.authIndex;
      const id = identityKey({ source: r.source, requestId: r.requestId, at: r.at, authIndex });
      if (!requests.has(id) || history.localSource === r.sourceId) requests.set(id, { request: r, authIndex });
    }
    // Client-log IDs omit the account. Deduplicate against attributed local usage, including totals that survived pruning.
    const matches = db.prepare(`SELECT key, provider, matched, json_extract(event, '$.authIndex') AS authIndex
      FROM usage_identities WHERE key IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify([...requests.keys()])) as { key: string; provider: string; matched: number; authIndex: string | null }[];
    const local = new Set(matches.filter(row => row.matched || row.authIndex === requests.get(row.key)?.authIndex
      || (row.authIndex && known.has(sourceKey('', row.provider, row.authIndex)))).map(row => row.key));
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
      const dailyKey = JSON.stringify([day, authIndex]);
      const total = daily.get(dailyKey) ?? { day, authIndex, costUsd: 0 };
      total.costUsd += event.costUsd;
      daily.set(dailyKey, total);
    }
  }
  const fromMs = history.state === 'ok' ? history.from : undefined;
  const summaries = estimateQuotaWindows(db, { ...context, samples }, { remote, fromMs });
  return { summaries, source, remoteSpend: [...daily.values()] };
}
