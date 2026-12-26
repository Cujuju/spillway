import { totalmem } from 'node:os';
import path from 'node:path';
import { PRUNING_BEFORE_KEY } from './requestPrune';
import type { ProxyCoverage } from '@shared/types';
import type { QuotaContext } from './quotaValue';
import type { PlanAccounts } from './planAccounts';
import { links, mergedSamples, type PlanHistory } from './planMeasurements';
import { HISTORY_RETENTION_MS } from './historyMerge';
import { ActivityLog, type ActivityConfig } from './activityStore';
import { ACTIVITY_FILES } from './activityStorage';
import { emptyDelta, HistoryFeed, OWN_CHECK_LIMIT, type HistorySource } from './clickhouseHistory';
import { affectsMerge, combineRequests, HISTORY_REQUESTS } from './historyRequests';
import { toBucket } from './activityTotals';
import { requestDay, requestPage } from './activityRequestReads';
import { invalidateSpend } from './retainedSpend';
import { caseSummaries } from './evalCaseStore';
import { validateAnnotation } from './evalCaseCodec';

// Leave space for the renderer, report working sets and the system on small machines.
const TEMP_BUDGET_BYTES = Math.min(totalmem() / 8, 1024 ** 3);

/** The newest local identity of an empty ledger. */
const NO_IDENTITY = { id: 0, key: '', event: '' };
/** Merge at least this often while local data changes, in case a change was not exported. */
const MERGE_AT_LEAST_MS = 15 * 60_000;

const VIEWS = `
CREATE TEMP VIEW request_settings AS SELECT * FROM main.request_settings UNION ALL
  SELECT key,record -> '$.settings',json_extract(record,'$.firstAt') FROM facts f
  WHERE kind='request-settings' AND NOT EXISTS(SELECT 1 FROM main.request_settings WHERE hash=f.key) GROUP BY key;
CREATE TEMP VIEW canary_results AS SELECT * FROM main.canary_results UNION ALL
  SELECT key,date(ms/1000.0,'unixepoch','localtime'),record FROM facts f
  WHERE kind='canary' AND NOT EXISTS(SELECT 1 FROM main.canary_results WHERE id=f.key) GROUP BY key;
CREATE TEMP VIEW thinking_test_runs AS SELECT * FROM main.thinking_test_runs UNION ALL
  SELECT key,json_extract(record,'$.settingKey'),record -> '$.test' FROM facts f
  WHERE kind='thinking-test' AND json_extract(record,'$.test.state')!='running'
  AND NOT EXISTS(SELECT 1 FROM main.thinking_test_runs WHERE id=f.key) GROUP BY key;
CREATE TEMP VIEW eval_cases AS SELECT * FROM main.eval_cases UNION ALL
  SELECT json_extract(record,'$.id'),json_extract(record,'$.revision'),json_extract(record,'$.createdAt'),
    json_extract(record,'$.annotation.title'),length(CAST(record AS BLOB)),record,NULL FROM facts f
  WHERE kind='eval-case' AND NOT EXISTS(SELECT 1 FROM main.eval_cases WHERE id=json_extract(f.record,'$.id')) GROUP BY key;
CREATE TEMP VIEW eval_replays AS SELECT * FROM main.eval_replays UNION ALL
  SELECT key,json_extract(record,'$.at'),record FROM facts f WHERE kind='eval-replay'
  AND NOT EXISTS(SELECT 1 FROM main.eval_replays WHERE id=f.key) GROUP BY key;
CREATE TEMP VIEW archive_attempts AS SELECT * FROM main.archive_attempts UNION ALL
  SELECT json_array(json_extract(record,'$.requestId'),json_extract(record,'$.at'),json_extract(record,'$.authIndex')),trace,record
  FROM facts f WHERE kind='attempt' AND NOT EXISTS(SELECT 1 FROM main.archive_attempts a WHERE a.trace_id=f.trace)
  AND NOT EXISTS(SELECT 1 FROM main.requests r INDEXED BY requests_by_trace WHERE json_extract(r.event,'$.traceId')=+f.trace
    AND r.day>=coalesce((SELECT value FROM main.meta WHERE key='${PRUNING_BEFORE_KEY}'),'')
    AND json_extract(r.event,'$.requestId')=json_extract(f.record,'$.requestId'))
  AND NOT EXISTS(SELECT 1 FROM extra_requests r INDEXED BY extra_trace WHERE json_extract(r.event,'$.traceId')=+f.trace
    AND json_extract(r.event,'$.requestId')=json_extract(f.record,'$.requestId')) GROUP BY key;
CREATE TEMP VIEW archive_entries AS SELECT trace_id,state,reason,path,search_key FROM main.archive_entries UNION ALL
  SELECT trace,json_extract(record,'$.state'),json_extract(record,'$.reason'),json_extract(record,'$.path'),NULL
  FROM facts f WHERE kind IN ('capture-end','capture','snapshot','finalized')
  AND NOT EXISTS(SELECT 1 FROM main.archive_entries WHERE trace_id=f.trace) GROUP BY trace HAVING max(seq);
`;

/** One private connection per destination. Only its TEMP schema is writable. */
export class ActivityHistory {
  readonly log: ActivityLog;
  private feed: HistoryFeed;
  private samples: PlanHistory;
  private mapping: ReturnType<typeof links> | undefined;
  private buckets: ReturnType<typeof toBucket>[] = [];
  private version = '';
  private fetched = emptyDelta();
  /** State of the last merge. */
  private merged = { at: 0, watermark: null as unknown, last: NO_IDENTITY, consumed: new Map<string, unknown>() as ReadonlyMap<string, unknown> };

  constructor(config: ActivityConfig, private source: HistorySource) {
    this.log = new ActivityLog({ ...config, readonly: true });
    const db = this.log.db;
    db.pragma('temp_store = MEMORY');
    this.feed = new HistoryFeed(db, source, {
      file: path.join(path.dirname(config.activityDb), ACTIVITY_FILES.historyCache), databaseKey: config.databaseKey,
    });
    const pageBytes = Number(db.pragma('temp.page_size', { simple: true }));
    db.pragma(`temp.max_page_count = ${Math.floor(TEMP_BUDGET_BYTES / pageBytes)}`);
    db.exec(HISTORY_REQUESTS + VIEWS);
    this.samples = { localSource: source.local, from: 0, samples: [], requests: [] };
  }

  close() {
    this.log.close();
    this.feed.close();
  }

  async sync(accounts: PlanAccounts, credentials: QuotaContext['credentials']) {
    await this.fetch();
    return this.merge(accounts, credentials);
  }

  /** Waits on the network without touching the merged tables, so reads can run meanwhile. */
  async fetch(): Promise<void> {
    await this.feed.refresh(this.fetched);
  }

  merge(accounts: PlanAccounts, credentials: QuotaContext['credentials']) {
    const db = this.log.db;
    return db.transaction(() => {
      const watermark = db.prepare("SELECT value FROM main.meta WHERE key='bucket-watermark'").pluck().get();
      const last = db.prepare('SELECT rowid AS id, key, event FROM main.usage_identities ORDER BY rowid DESC LIMIT 1').get() as typeof NO_IDENTITY | undefined ?? NO_IDENTITY;
      const oldest = db.prepare(`SELECT min(day) AS day FROM main.requests
        WHERE day>=coalesce((SELECT value FROM main.meta WHERE key='${PRUNING_BEFORE_KEY}'),'')`).get();
      const version = JSON.stringify([oldest, accounts, credentials.map(c => c.id)]);
      const { changed } = this.fetched;
      if (version === this.version && !this.stale(watermark)) {
        this.fetched = emptyDelta();
        this.merged.last = last;
        return { changed, buckets: this.buckets };
      }
      // A merge that fails partway must run again.
      this.version = '';
      this.samples.from = Date.now() - HISTORY_RETENTION_MS;
      const samples = db.prepare("SELECT origin,record FROM facts WHERE kind='usage-sample' AND origin!=? AND ms>=?");
      this.samples.samples = (samples.all(this.source.local, this.samples.from) as { origin: string; record: string }[])
        .map(r => ({ sourceId: r.origin, sample: JSON.parse(r.record) }));
      const maps = db.prepare(`SELECT DISTINCT origin,record -> '$.accounts' AS accounts FROM facts
        WHERE kind='usage-sample' AND origin!=? AND ms<? AND json_type(record,'$.accounts')='object'`);
      this.samples.accountLinks = (maps.all(this.source.local, this.samples.from) as { origin: string; accounts: string }[])
        .map(r => ({ sourceId: r.origin, accounts: JSON.parse(r.accounts) }));
      this.mapping = links(this.samples, accounts, credentials);
      const { totals, consumed } = combineRequests(db, this.source.local, (origin, provider, auth) => {
        const match = this.mapping?.bySourceAuth.get(origin)?.get(JSON.stringify(['', provider, auth]));
        return match && match !== 'unrelated' ? match.authIndex : auth;
      });
      this.log.pricesChanged();
      invalidateSpend(db);
      this.buckets = totals.map(toBucket);
      this.version = version;
      this.fetched = emptyDelta();
      this.merged = { at: Date.now(), watermark, last, consumed };
      return { changed: true, buckets: this.buckets };
    })();
  }

  /** Whether anything that arrived, or changed on this device, could alter the merged tables. */
  private stale(watermark: unknown): boolean {
    const { at, last, consumed } = this.merged, { merge, identities, totals } = this.fetched;
    if (merge || (watermark !== this.merged.watermark && Date.now() - at >= MERGE_AT_LEAST_MS)) return true;
    // Replacing the newest identity reuses its row id.
    const added = this.log.db.prepare('SELECT key FROM main.usage_identities WHERE rowid>? OR (rowid=? AND (key IS NOT ? OR event IS NOT ?)) LIMIT ?')
      .pluck().all(last.id, last.id, last.key, last.event, OWN_CHECK_LIMIT + 1) as string[];
    return added.length > OWN_CHECK_LIMIT || affectsMerge(this.log.db, new Set([...added, ...identities]), totals, consumed);
  }

  compare(query: Parameters<ActivityLog['compare']>[0], quota?: QuotaContext) {
    const samples = quota && this.mapping ? mergedSamples(quota, this.samples, this.mapping) : [];
    return this.log.db.transaction(() => this.log.compare(query, quota && { ...quota, samples }))();
  }

  page(query: Parameters<ActivityLog['page']>[0]) {
    return requestPage(() => this.log.db, query, true);
  }

  day(day: string, failedOnly = false, scope?: Parameters<ActivityLog['day']>[2]) {
    return requestDay(() => this.log.db, day, failedOnly, scope, true);
  }

  setPrices(prices: Parameters<ActivityLog['setPrices']>[0]) {
    this.log.setPrices(prices);
    this.version = '';
  }

  coverage(): ProxyCoverage {
    const db = this.log.db;
    const { first } = db.prepare(`SELECT min(at) AS first FROM (
      SELECT value AS at FROM main.meta WHERE key='first-matchable-proxy'
      UNION ALL SELECT min(at) FROM extra_coverage WHERE source='proxy' AND matchable=1)`).get() as { first: string | null };
    if (!first) return { since: null, clients: [] };
    const clients = db.prepare(`SELECT provider,client,count(*) AS requests,sum(matched) AS viaProxy FROM (
      SELECT key,provider,client,max(matched,key IN (SELECT key FROM replaced_clients), key IN (SELECT key FROM extra_coverage WHERE matched=1)) AS matched
      FROM main.usage_identities WHERE source='client-log' AND at>=?
      UNION ALL SELECT key,provider,client,matched FROM extra_coverage c WHERE source='client-log' AND at>=?
      AND NOT EXISTS(SELECT 1 FROM main.usage_identities WHERE key=c.key)
    ) GROUP BY provider,client ORDER BY requests DESC`).all(first, first) as ProxyCoverage['clients'];
    return { since: Date.parse(first), clients };
  }

  names(ids: string[]) {
    const rows = this.log.db.prepare(`SELECT key,json_extract(record,'$.title') AS title FROM facts
      WHERE kind='conversation-title' AND key IN (SELECT value FROM json_each(?)) ORDER BY seq`).all(JSON.stringify(ids));
    return Object.fromEntries((rows as { key: string; title: string }[]).filter(r => typeof r.title === 'string').map(r => [r.key, r.title]));
  }

  evalList() {
    const db = this.log.db;
    const local = db.prepare('SELECT 1 FROM main.eval_cases WHERE id=?');
    const rows = caseSummaries(db);
    for (const row of rows) if (!local.get(row.id)) {
      row.remote = true;
      const entry = db.prepare("SELECT snapshot FROM eval_cases WHERE id=? AND revision=?").get(row.id, row.revision) as { snapshot: string };
      row.annotation = validateAnnotation(JSON.parse(entry.snapshot).annotation);
    }
    return rows;
  }
}
