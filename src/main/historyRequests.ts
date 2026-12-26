import { localDay } from '@shared/activityCounts';
import type { ActivityEvent } from '@shared/types';
import type { Db } from './activityDb';
import { toStored } from './activityRequestRow';
import { historyTotals, countKeys, type Account } from './historyTotals';
import type { ActivityTotal } from './activityTotals';
import { countedUsage, identityEvent, identityKey, identityKeySql, totalBase, type IdentityRow } from './usageLedger';
import { PRUNING_BEFORE_KEY } from './requestPrune';
import { fallbackKey, normalizedSession, sameUsage } from './usageMerge';

export const HISTORY_REQUESTS = `
CREATE TEMP TABLE extra_requests(id INTEGER PRIMARY KEY, day TEXT, failed INTEGER, event TEXT, key TEXT UNIQUE);
CREATE INDEX temp.extra_day ON extra_requests(day,id);
CREATE INDEX temp.extra_session ON extra_requests(json_extract(event,'$.sessionId'));
CREATE INDEX temp.extra_parent ON extra_requests(json_extract(event,'$.parentSessionId'));
CREATE INDEX temp.extra_identity ON extra_requests (${identityKeySql('event')});
CREATE INDEX temp.extra_trace ON extra_requests(json_extract(event,'$.traceId'));
CREATE INDEX temp.extra_upstream ON extra_requests(json_extract(event,'$.upstreamId')) WHERE json_extract(event,'$.upstreamId') IS NOT NULL;
CREATE INDEX temp.extra_time ON extra_requests(json_extract(event,'$.at'));
CREATE TEMP TABLE replaced_clients(id INTEGER, key TEXT PRIMARY KEY);
CREATE TEMP VIEW requests AS
  SELECT * FROM main.requests WHERE day >= coalesce((SELECT value FROM main.meta WHERE key='${PRUNING_BEFORE_KEY}'),'')
  AND id NOT IN (SELECT id FROM replaced_clients WHERE id IS NOT NULL)
  UNION ALL SELECT id,day,failed,event FROM extra_requests;
CREATE TEMP VIEW meta AS SELECT * FROM main.meta WHERE key!='${PRUNING_BEFORE_KEY}';
CREATE TEMP TABLE extra_totals(key TEXT PRIMARY KEY, total TEXT);
CREATE TEMP VIEW activity_totals AS SELECT * FROM main.activity_totals UNION ALL SELECT * FROM extra_totals;
CREATE TEMP TABLE extra_coverage(key TEXT PRIMARY KEY, source TEXT, provider TEXT, client TEXT, at TEXT, matched INTEGER, matchable INTEGER);
`;

type Fact = { origin: string; record: string };

/** The stored request behind a local identity; a null id means its row is pruned or merged into its partner. */
const ownRequest = (db: Db) => db.prepare(`SELECT i.source, i.matched, r.id FROM main.usage_identities i LEFT JOIN main.requests r
    ON r.id=i.row_id AND r.day>=coalesce((SELECT value FROM main.meta WHERE key='${PRUNING_BEFORE_KEY}'),'') AND json_extract(r.event,'$.requestId')=json_extract(i.event,'$.requestId')
      AND json_extract(r.event,'$.at')=i.at AND coalesce(json_extract(r.event,'$.source'),'proxy')=i.source
      AND json_extract(r.event,'$.authIndex') IS json_extract(i.event,'$.authIndex')
    WHERE i.key=?`);

/** A local identity as a merge read it; other devices' requests were paired by it. */
export const identityState = (db: Db) => db.prepare('SELECT json_array(key,matched,row_id,event) FROM main.usage_identities WHERE key=?').pluck();

/** Whether new or changed local records could alter the last merge: another device holds the same request, or its counterpart. */
export function affectsMerge(db: Db, identities: Iterable<string>, totals: Iterable<string>, consumed: ReadonlyMap<string, unknown>): boolean {
  const state = identityState(db);
  for (const [key, merged] of consumed) if (state.get(key) !== merged) return true;
  const hasTotal = db.prepare('SELECT 1 FROM main.activity_totals WHERE key=?');
  for (const key of totals) if (!hasTotal.get(key)) return true;
  const own = ownRequest(db);
  const identity = db.prepare('SELECT * FROM main.usage_identities WHERE key=?');
  const extra = db.prepare('SELECT 1 FROM extra_requests WHERE key=?');
  const byUpstream = db.prepare("SELECT event FROM extra_requests WHERE json_extract(event,'$.upstreamId')=?").pluck();
  const bySession = db.prepare("SELECT event FROM extra_requests WHERE json_extract(event,'$.sessionId')=? OR (json_extract(event,'$.sessionId')>=? AND json_extract(event,'$.sessionId')<?)").pluck();
  for (const key of identities) {
    const row = own.get(key) as { source: string; matched: number; id: number | null } | undefined;
    // The merge fills in a pruned request's details, except for a transcript its proxy request replaced.
    if (!row || (row.id === null && !(row.matched && row.source === 'client-log')) || consumed.has(key) || extra.get(key)) return true;
    if (row.matched) continue;
    const e = identityEvent(identity.get(key) as IdentityRow), session = normalizedSession(e.sessionId);
    const candidates = [...(e.upstreamId ? byUpstream.all(e.upstreamId) : []), ...(session ? bySession.all(session, `${session}:agent:`, `${session}:agent;`) : [])] as string[];
    if (candidates.some((s) => { const other = JSON.parse(s) as ActivityEvent; return (other.source ?? 'proxy') !== e.source && sameUsage(other, e); })) return true;
  }
  return false;
}

export function combineRequests(db: Db, local: string, account: Account) {
  db.exec(`DELETE FROM replaced_clients; DELETE FROM extra_requests; DELETE FROM extra_totals; DELETE FROM extra_coverage;
    INSERT INTO extra_coverage
    SELECT key,json_extract(record,'$.source'),json_extract(record,'$.provider'),json_extract(record,'$.client'),
      strftime('%Y-%m-%dT%H:%M:%fZ',ms/1000.0,'unixepoch'),max(json_extract(record,'$.matched')),max(json_extract(record,'$.matchable'))
    FROM facts WHERE kind='coverage' GROUP BY key;`);
  const own = ownRequest(db);
  const insert = db.prepare('INSERT OR IGNORE INTO extra_requests VALUES(?,?,?,?,?)');
  const matched = db.prepare("SELECT 1 FROM extra_coverage WHERE key=? AND matched=1");
  const sourceMatched = db.prepare("SELECT 1 FROM facts WHERE kind='coverage' AND origin=? AND key=? AND json_extract(record,'$.matched')=1");
  const totals = historyTotals(db, local, account);
  const perSource = new Set<string>();
  const localById = db.prepare('SELECT * FROM main.usage_identities WHERE upstream_id=? AND source=? AND matched=0');
  const localBySession = db.prepare('SELECT * FROM main.usage_identities WHERE fallback_key=? AND source=? AND matched=0');
  const consumed = new Set<string>();
  const localPartner = (e: ActivityEvent, pairedOn?: string) => {
    const opposite = e.source === 'proxy' ? 'client-log' : 'proxy';
    const matches = (r: IdentityRow) => !consumed.has(r.key) && sameUsage(identityEvent(r), e)
      && (pairedOn ? !!sourceMatched.get(pairedOn, r.key) : !matched.get(r.key));
    const exact = e.upstreamId ? (localById.all(e.upstreamId, opposite) as IdentityRow[]).find(matches) : undefined;
    return exact ?? (e.sessionId ? (localBySession.all(fallbackKey(e), opposite) as IdentityRow[]).find(matches) : undefined);
  };
  const replace = db.prepare('INSERT INTO replaced_clients VALUES(?,?)');
  const mark = db.prepare('UPDATE extra_coverage SET matched=1 WHERE key=?');
  const adjustments: ActivityTotal[] = [];
  const proxies = new Map<string, ActivityEvent[]>();
  const used = new Set<ActivityEvent>();
  const matchKeys = (e: ActivityEvent) => [e.upstreamId && JSON.stringify([e.provider, e.upstreamId]), e.sessionId && fallbackKey(e)].filter((k): k is string => !!k);
  const ordered = db.prepare(`SELECT rowid FROM facts WHERE kind='request'
    ORDER BY coalesce(json_extract(record,'$.source'),'proxy')='client-log', origin!=?, seq DESC`);
  const seen = new Set<string>();
  const request = db.prepare("SELECT origin,record FROM facts WHERE rowid=?");
  const stored = (rowid: number, record: string) => toStored({ id: rowid - Number.MAX_SAFE_INTEGER, event: record });
  const accepted: { rowid: number; authIndex: string | null; key: string }[] = [];
  for (const rowid of ordered.pluck().all(local) as number[]) {
    const { origin, record } = request.get(rowid) as Fact;
    const e = stored(rowid, record);
    if (typeof e.requestId !== 'string' || !Number.isFinite(Date.parse(e.at)) || typeof e.model !== 'string'
      || typeof e.provider !== 'string' || typeof e.failed !== 'boolean') throw new Error('Invalid history request');
    const sourceKey = identityKey(e);
    const original = JSON.stringify([origin, sourceKey]);
    if (perSource.has(original)) continue;
    perSource.add(original);
    // Source totals exclude matched transcripts and count only the latest request revision.
    const paired = !!sourceMatched.get(origin, sourceKey);
    if (paired && e.source === 'client-log') continue;
    const interval = totals.contribution(origin, e);
    e.authIndex = account(origin, e.provider, e.authIndex);
    const key = identityKey(e);
    if (seen.has(key)) continue;
    seen.add(key);
    const recorded = own.get(key) as { matched: number; id: number | null } | undefined;
    const matchedAlready = paired || !!matched.get(sourceKey);
    if (!recorded && (!matchedAlready || (paired && e.source === 'proxy'))) {
      // A proxy paired at origin can only replace a transcript marked as matched by that same device.
      const localMatch = localPartner(e, paired ? origin : undefined);
      if (localMatch) {
        consumed.add(localMatch.key);
        if (e.source === 'client-log') { mark.run(key); continue; }
        // The proxy owns timing and usage. Suppress the local transcript in this reader only.
        const retained = own.get(localMatch.key) as { id: number | null };
        replace.run(retained.id, localMatch.key);
        const delta = countedUsage(localMatch);
        for (const k of countKeys) delta[k] *= -1;
        adjustments.push({ ...totalBase(localMatch), ...delta });
        used.add(e);
      }
    }
    if (e.source === 'client-log') {
      if (recorded?.matched || matched.get(key) || consumed.has(key)) continue;
      const partner = matchKeys(e).map(k => proxies.get(k)?.find(p => !used.has(p) && sameUsage(p, e))).find(Boolean);
      if (partner) { used.add(partner); mark.run(key); continue; }
    } else if (!recorded && !used.has(e) && !matchedAlready) {
      for (const k of matchKeys(e)) {
        const list = proxies.get(k) ?? [];
        list.push(e);
        proxies.set(k, list);
      }
    }
    if (recorded?.id != null) continue;
    accepted.push({ rowid, authIndex: e.authIndex, key });
    // Pruned local details still have a ledger entry and their costs remain in local totals.
    if (!recorded) totals.include(interval, e);
  }

  // SQLite fills table pages only when ids ascend. Newest first leaves them half empty, so TEMP reaches its cap twice as soon.
  for (const { rowid, authIndex, key } of accepted.sort((a, b) => a.rowid - b.rowid)) {
    const e = { ...stored(rowid, (request.get(rowid) as Fact).record), authIndex };
    insert.run(e.id, localDay(Date.parse(e.at)), Number(e.failed), JSON.stringify(e), key);
  }

  const state = identityState(db);
  return { totals: totals.finish(adjustments), consumed: new Map([...consumed].map((key) => [key, state.get(key)])) };
}
