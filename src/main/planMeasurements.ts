import { localDay } from '@shared/activityCounts';
import type { OlderRead } from '@shared/activityOlder';
import { SUBSCRIPTION_PROVIDERS } from '@shared/planPrices';
import {
  PLAN_ALIAS_IGNORE,
  planAccountAliasKey,
  type PlanMeasurements,
  type UnmatchedAccountReason,
  type UnmatchedPlanAccount,
} from '@shared/planValue';
import type { HistorySample } from '@shared/types';
import type { Db } from './activityDb';
import { connectionStatements } from './connectionStatements';
import { API_KEY_ACCOUNT, credentialIdHash, type PlanAccounts } from './planAccounts';
import type { SpendEvent } from './quotaSpend';
import { estimateQuotaWindows, type QuotaContext, type QuotaCredentialContext } from './quotaValue';
import { oldestRetainedDay } from './requestPrune';
import { decodeSpend } from './retainedSpend';
import { identityKey } from './usageLedger';

export type PlanRequest = Parameters<typeof decodeSpend>[0] & {
  requestId: string;
  source: 'proxy' | 'client-log';
  sourceId: string;
  sourceLabel?: string | null;
  accountKey?: string;
};
export interface PlanAccountLinkRow {
  sourceId: string;
  provider: string;
  authIndex: string;
  key: string | null;
  credentialIdHash: string | null;
}
export interface PlanHistory {
  localSource: string;
  from: number;
  samples: { sourceId: string; sample: HistorySample }[];
  requests: PlanRequest[];
  /** Distinct account maps from usage-sample rows across the projection window. */
  accountLinks?: { sourceId: string; accounts: PlanAccounts }[];
  /** Durable account-link rows exported under the requests store (keyed by provider + authIndex, hashed credential IDs). */
  accountLinkRows?: PlanAccountLinkRow[];
}

type Match = QuotaCredentialContext | 'unrelated' | null;

const statementsFor = connectionStatements({
  identities: `SELECT key, provider, matched, json_extract(event, '$.authIndex') AS authIndex
    FROM usage_identities WHERE key IN (SELECT value FROM json_each(?))`,
  accountLinks: 'SELECT provider, auth_index, credential_id, account_key FROM account_links',
});

const sourceKey = (source: string, provider: string, id: string) => JSON.stringify([source, provider, id]);
const SHA256_HEX = /^[0-9a-f]{64}$/;

const isSubscriptionCredential = (c: QuotaCredentialContext, accounts: PlanAccounts): boolean =>
  accounts[`api:${c.authIndex}`]?.key !== null && (SUBSCRIPTION_PROVIDERS.has(c.provider) || c.planLabel !== null || c.windows.length > 0);

function localAccountLinks(db: Db, localSource: string): PlanAccountLinkRow[] {
  const rows = statementsFor(db).accountLinks.all() as {
    provider: string; auth_index: string; credential_id: string | null; account_key: string | null;
  }[];
  return rows.map((r) => ({
    sourceId: localSource,
    provider: r.provider,
    authIndex: r.auth_index,
    key: r.account_key,
    credentialIdHash: r.credential_id ? (SHA256_HEX.test(r.credential_id) ? r.credential_id : credentialIdHash(r.credential_id)) : null,
  }));
}

/** A source can change accounts at a path. An ambiguous mapping must never transfer spend to another account. */
export function links(
  history: PlanHistory,
  accounts: PlanAccounts,
  credentials: QuotaCredentialContext[],
  localRows: readonly PlanAccountLinkRow[] = [],
  ambiguousCredIds: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
  resolveAlias: (sourceId: string, provider: string, authIndex: string, accountKey?: string, allowedIds?: ReadonlySet<string>) => Match | undefined = () => undefined,
) {
  const byKey = new Map(credentials.flatMap((c) => (accounts[c.id]?.key ? [[accounts[c.id]!.key!, c] as const] : [])));
  const bySourceAuth = new Map<string, Map<string, Match>>();
  const bySourceId = new Map<string, Map<string, Match>>();
  const bind = (outer: Map<string, Map<string, Match>>, source: string, innerKey: string, c: Match) => {
    let map = outer.get(source);
    if (!map) { map = new Map(); outer.set(source, map); }
    map.set(innerKey, map.has(innerKey) && map.get(innerKey) !== c ? null : c);
  };
  const applyRow = (row: PlanAccountLinkRow) => {
    const allowedIds = row.key ? ambiguousCredIds.get(row.key) : undefined;
    if (allowedIds) {
      // Digest-specific aliases resolve remote quota samples (`bySourceId`) without leaking onto unstamped requests (`bySourceAuth`).
      const sampleMatch = resolveAlias(row.sourceId, row.provider, row.authIndex, row.key ?? undefined, allowedIds) ?? null;
      bind(bySourceAuth, row.sourceId, sourceKey('', row.provider, row.authIndex), null);
      if (row.credentialIdHash) bind(bySourceId, row.sourceId, row.credentialIdHash, sampleMatch);
      return;
    }
    const c = row.key ? byKey.get(row.key) : undefined;
    const match: Match = c?.provider === row.provider ? c : 'unrelated';
    bind(bySourceAuth, row.sourceId, sourceKey('', row.provider, row.authIndex), match);
    if (row.credentialIdHash) bind(bySourceId, row.sourceId, row.credentialIdHash, match);
  };
  const applyMap = (sourceId: string, map: PlanAccounts | undefined) => {
    if (!map) return;
    for (const [id, entry] of Object.entries(map)) {
      const idHash = entry.key === null && id.startsWith('api:') ? null : credentialIdHash(id);
      applyRow({ sourceId, provider: entry.provider, authIndex: entry.authIndex, key: entry.key, credentialIdHash: idHash });
    }
  };
  for (const row of localRows) applyRow(row);
  for (const row of history.accountLinkRows ?? []) applyRow(row);
  for (const { sourceId, accounts: remoteAccounts } of history.accountLinks ?? []) applyMap(sourceId, remoteAccounts);
  for (const { sourceId, sample } of history.samples) applyMap(sourceId, sample.accounts);
  return { byKey, bySourceAuth, bySourceId };
}

/** Merge readings onto a single timeline. A remote poll never contributes a second copy of the same quota movement. */
export function mergedSamples(context: QuotaContext, history: PlanHistory, mapping: ReturnType<typeof links>): HistorySample[] {
  if (!history.samples.length) return context.samples;
  const samples = [...context.samples];
  const hashCache = new Map<string, string>();
  const hashOf = (id: string) => {
    let digest = hashCache.get(id);
    if (!digest) { digest = credentialIdHash(id); hashCache.set(id, digest); }
    return digest;
  };
  for (const { sourceId, sample } of history.samples) {
    if (Date.parse(sample.at) < history.from) continue;
    const byId = mapping.bySourceId.get(sourceId);
    if (!byId) continue;
    const used: HistorySample['used'] = {}, resets: HistorySample['used'] = {}, observed: HistorySample['used'] = {};
    for (const [id, windows] of Object.entries(sample.used)) {
      const c = byId.get(hashOf(id));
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
export function planMeasurements(
  db: Db,
  context: QuotaContext,
  accounts: PlanAccounts,
  history: OlderRead<PlanHistory>,
  aliases?: Readonly<Record<string, string>>,
  ambiguousKeys?: Readonly<Record<string, readonly string[]>>,
): PlanMeasurements {
  const remote = new Map<string, SpendEvent[]>();
  const remoteSpend: { day: string; authIndex: string; costUsd: number }[] = [];
  const unmatchedMap = new Map<string, UnmatchedPlanAccount>();
  const sourceLabels: Record<string, string> = {};
  const retained = oldestRetainedDay(db);
  let source: PlanMeasurements['source'] = history.state;
  let samples = context.samples;
  if (history.state === 'ok') {
    const subscriptionCreds = context.credentials.filter((c) => isSubscriptionCredential(c, accounts));
    const subscriptionProviders = new Set(subscriptionCreds.map((c) => c.provider));
    const credById = new Map(subscriptionCreds.map((c) => [c.id, c]));
    const ambiguousCredIds = new Map(Object.entries(ambiguousKeys ?? {}).map(([k, ids]) => [k, new Set(ids)]));
    const resolveAlias = (
      sourceId: string,
      provider: string,
      authIndex: string,
      accountKey?: string,
      allowedIds?: ReadonlySet<string>,
    ): Match | undefined => {
      const checkTarget = (target: string | undefined): Match | undefined => {
        if (target === PLAN_ALIAS_IGNORE) return 'unrelated';
        if (!target) return undefined;
        if (allowedIds && !allowedIds.has(target)) return undefined;
        const targetCred = credById.get(target);
        return targetCred && targetCred.provider === provider ? targetCred : undefined;
      };
      if (accountKey) {
        const specific = checkTarget(aliases?.[planAccountAliasKey(sourceId, provider, authIndex, accountKey)]);
        if (specific) return specific;
      }
      return checkTarget(aliases?.[planAccountAliasKey(sourceId, provider, authIndex)]);
    };
    const mapping = links(history, accounts, subscriptionCreds, localAccountLinks(db, history.localSource), ambiguousCredIds, resolveAlias);
    samples = mergedSamples(context, history, mapping);
    const known = new Map<string, Match>(context.credentials.map((c) => [
      sourceKey('', c.provider, c.authIndex),
      isSubscriptionCredential(c, accounts) ? c : 'unrelated',
    ]));
    // Cache resolved (sourceId, provider, authIndex) triples for requests without per-request accountKey.
    const resolvedCache = new Map<string, Map<string, Map<string, { match: Match | undefined; reason?: UnmatchedAccountReason }>>>();
    const resolveSlot = (sourceId: string, provider: string, authIndex: string): { match: Match | undefined; reason?: UnmatchedAccountReason } => {
      let byProvider = resolvedCache.get(sourceId);
      if (!byProvider) { byProvider = new Map(); resolvedCache.set(sourceId, byProvider); }
      let byAuth = byProvider.get(provider);
      if (!byAuth) { byAuth = new Map(); byProvider.set(provider, byAuth); }
      if (byAuth.has(authIndex)) return byAuth.get(authIndex)!;
      const pairKey = sourceKey('', provider, authIndex);
      const sourceMap = mapping.bySourceAuth.get(sourceId);
      const match = sourceMap?.has(pairKey) ? sourceMap.get(pairKey) : known.get(pairKey);
      let result: { match: Match | undefined; reason?: UnmatchedAccountReason };
      if (match) result = { match };
      else if (sourceMap?.get(pairKey) === null) result = { match: null, reason: 'ambiguous' };
      else if (!sourceMap || sourceMap.size === 0) result = { match: undefined, reason: 'no-links' };
      else result = { match: undefined, reason: 'unlisted-auth' };
      byAuth.set(authIndex, result);
      return result;
    };
    const resolveRequest = (
      r: PlanRequest,
      provider: string,
      authIndex: string,
    ): { match: Match | undefined; reason?: UnmatchedAccountReason; accountKey?: string; allowedAccountIds?: string[] } => {
      // Stamped per-request identities take precedence over slot aliases so legacy overrides never sweep stamped traffic.
      if (r.accountKey) {
        if (r.accountKey === API_KEY_ACCOUNT) return { match: 'unrelated' };
        const allowedIds = ambiguousCredIds.get(r.accountKey);
        if (allowedIds) {
          const aliased = resolveAlias(r.sourceId, provider, authIndex, r.accountKey, allowedIds);
          return aliased ? { match: aliased } : { match: null, reason: 'ambiguous', accountKey: r.accountKey, allowedAccountIds: [...allowedIds] };
        }
        const byAccountKey = mapping.byKey.get(r.accountKey);
        return { match: byAccountKey?.provider === provider ? byAccountKey : 'unrelated' };
      }
      const aliased = resolveAlias(r.sourceId, provider, authIndex);
      if (aliased) return { match: aliased };
      return resolveSlot(r.sourceId, provider, authIndex);
    };
    const requests = new Map<string, { request: PlanRequest; authIndex: string }>();
    for (const r of history.requests) {
      if (!r.provider || !r.authIndex || !r.at) continue;
      if (r.sourceLabel && !sourceLabels[r.sourceId]) sourceLabels[r.sourceId] = r.sourceLabel;
      if (!subscriptionProviders.has(r.provider)) continue;
      const { match: c, reason, accountKey: unmatchedKey, allowedAccountIds } = resolveRequest(r, r.provider, r.authIndex);
      if (c === 'unrelated') continue;
      if (!c) {
        source = 'partial';
        const aliasKey = planAccountAliasKey(r.sourceId, r.provider, r.authIndex, unmatchedKey);
        const entry = unmatchedMap.get(aliasKey);
        if (entry) {
          entry.requests += 1;
          if (r.at > entry.lastSeenAt) entry.lastSeenAt = r.at;
          if (!entry.sourceLabel && r.sourceLabel) entry.sourceLabel = r.sourceLabel;
        } else {
          unmatchedMap.set(aliasKey, {
            sourceId: r.sourceId,
            sourceLabel: r.sourceLabel ?? null,
            provider: r.provider,
            authIndex: r.authIndex,
            ...(unmatchedKey ? { accountKey: unmatchedKey } : {}),
            requests: 1,
            lastSeenAt: r.at,
            reason: reason ?? 'no-links',
            ...(allowedAccountIds ? { allowedAccountIds } : {}),
          });
        }
        continue;
      }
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
    const addRemoteSpend = (targetAuth: string, day: string, deltaUsd: number) => {
      let byDay = dailyByAuth.get(targetAuth);
      if (!byDay) { byDay = new Map(); dailyByAuth.set(targetAuth, byDay); }
      let total = byDay.get(day);
      if (!total) { total = { day, authIndex: targetAuth, costUsd: 0 }; byDay.set(day, total); remoteSpend.push(total); }
      total.costUsd += deltaUsd;
    };
    for (const [id, { request: r, authIndex }] of requests) {
      const row = decodeSpend(r);
      if (!row) continue;
      const { event } = row;
      const day = localDay(event.atMs);
      const localRowPresent = (history.localSource === r.sourceId || local.has(id)) && retained !== null && day >= retained;
      if (localRowPresent) continue;
      if (event.atMs >= history.from) {
        const events = remote.get(authIndex);
        if (events) events.push(event); else remote.set(authIndex, [event]);
      }
      // Expired local requests relinked from another authIndex move monthly spend off the old index when still shown in Plans.
      const isRelinkedLocal = history.localSource === r.sourceId && r.authIndex !== authIndex;
      const countedForTarget = (history.localSource === r.sourceId && r.authIndex === authIndex) || local.has(id);
      if (countedForTarget || event.costUsd === null) continue;
      addRemoteSpend(authIndex, day, event.costUsd);
      if (isRelinkedLocal && r.authIndex && r.provider) {
        const original = known.get(sourceKey('', r.provider, r.authIndex));
        if (original && original !== 'unrelated') addRemoteSpend(r.authIndex, day, -event.costUsd);
      }
    }
  }
  const fromMs = history.state === 'ok' ? history.from : undefined;
  const summaries = estimateQuotaWindows(db, { ...context, samples }, { remote, fromMs });
  const unmatched = [...unmatchedMap.values()].sort((a, b) =>
    b.requests - a.requests || b.lastSeenAt.localeCompare(a.lastSeenAt) || a.provider.localeCompare(b.provider) || a.authIndex.localeCompare(b.authIndex));
  return { summaries, source, remoteSpend, unmatched, sourceLabels };
}
