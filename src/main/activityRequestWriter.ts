import { addCounts, emptyCounts, localDay } from '@shared/activityCounts';
import { normalizeTransport } from '@shared/activityTransport';
import type { ActivityBucket, ActivityEvent, StoredActivityEvent } from '@shared/types';
import { CONVERSATION_KEY_SQL, type Db } from './activityDb';
import { toStored, type RequestRow } from './activityRequestRow';
import { invalidateActivityPrices } from './activityReprice';
import { addToTotals, storedTotalKey, toBucket, type ActivityTotal } from './activityTotals';
import type { ActivityTotalsCache } from './activityTotalsCache';
import { oldestKeptDay, preserveImportedCost } from './activityTransfer';
import { mergeClaudeBlocks } from './usageMetadataMerge';
import { antigravityLogContext, antigravityOAuthTokenPath, clientLogKey, type ClientLogProvider } from './clientLogPaths';
import { readAntigravityOAuthEmail } from './clientLogSync';
import type { ImportedEvent } from './clientLogImport';
import { connectionStatements } from './connectionStatements';
import { matchLegacyUsage } from './legacyUsage';
import { accountLinkKey, API_KEY_ACCOUNT, credentialIdHash, type PlanAccounts } from './planAccounts';
import { markExpired, pruningBefore, requestPrune } from './requestPrune';
import { identityKey, isNewUsage, reconcileUsage, rememberUsage, type AccountedActivityEvent } from './usageLedger';
import { relinkRequestParents, relinkAntigravityAccounts, unattributedAntigravityCheckpoints } from './activityRelink';

const conversationKey = (e: ActivityEvent) => `${e.sessionId}|${e.model}`;
const statementsFor = connectionStatements({
  saveSettings: 'INSERT OR IGNORE INTO request_settings VALUES (?, ?, ?)',
  upsertAccountLink: `INSERT INTO account_links (key, provider, auth_index, credential_id, account_key, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET credential_id = excluded.credential_id, account_key = excluded.account_key, updated_at = excluded.updated_at
    WHERE credential_id IS NOT excluded.credential_id OR account_key IS NOT excluded.account_key`,
  checkpoint: 'SELECT state FROM client_log_checkpoints WHERE path = ?',
  changes: 'SELECT total_changes() AS n',
  saveCheckpoint: 'INSERT OR REPLACE INTO client_log_checkpoints VALUES (?, ?)',
  storedRequest: 'SELECT id, event FROM requests WHERE id = (SELECT row_id FROM usage_identities WHERE key = ?)',
  identity: 'SELECT 1 FROM usage_identities WHERE key = ?',
  saveTotal: 'INSERT OR REPLACE INTO activity_totals (key, total) VALUES (?, ?)',
  insertRequest: 'INSERT INTO requests (day, failed, event) VALUES (?, ?, ?)',
  linkIdentity: 'UPDATE usage_identities SET row_id = ? WHERE key = ?',
  identityRow: 'SELECT row_id FROM usage_identities WHERE key = ?',
  conversation: `SELECT event FROM requests WHERE (${CONVERSATION_KEY_SQL}) = (?, ?) ORDER BY id DESC LIMIT 1`,
});

interface ImportBatch {
  totals?: Map<string, ActivityTotal>;
  dirty: Map<string, ActivityTotal>;
  mutations: number;
}

export class ActivityRequestWriter {
  private prunedOn = '';
  /** This worker is the sole checkpoint writer; retain reads until the connection closes. */
  private checkpoints = new Map<string, string | undefined>();
  /** Latest account per conversation and model (conversationKey), filled from the database on first sight. */
  private conversationAccounts = new Map<string, string | null>();
  /** Maps `provider:email` (lowercased) to proxy credential `authIndex` for local-log attribution. */
  private accounts = new Map<string, string>();
  /** Current live snapshot's unambiguous `accountLinkKey(provider, authIndex)` → stamped `accountKey`. Never uses stale history. */
  private currentAuthLinks = new Map<string, string>();
  /** Child→parent links discovered from summary DBs; applied on append and backfilled once per new link. */
  private knownParents = new Map<string, string>();

  constructor(
    private readonly openDb: () => Db,
    private readonly retentionDays: () => number,
    private readonly totalsCache: ActivityTotalsCache,
    private readonly revise: () => void,
    private readonly pruneRequests: () => void,
  ) {}
  private get db(): Db { return this.openDb(); }
  private get statements() { return statementsFor(this.db); }

  resolveAccount(provider: ClientLogProvider, email: string): string | null {
    return this.accounts.get(`${provider}:${email.trim().toLowerCase()}`) ?? null;
  }

  relinkParents(parents: ReadonlyMap<string, string>): boolean {
    const changed = relinkRequestParents(this.openDb, this.knownParents, parents);
    if (changed) this.revise();
    return changed;
  }

  private lookupAccountKey(provider: string, authIndex: string | null): string | undefined {
    return authIndex ? this.currentAuthLinks.get(accountLinkKey(provider, authIndex)) : undefined;
  }

  async setAccountMap(accounts: Record<string, string>, resolveAccount: (email: string) => string | null, links?: PlanAccounts): Promise<boolean> {
    this.accounts = new Map(Object.entries(accounts).map(([k, v]) => [k.toLowerCase(), v]));
    if (links) {
      const now = new Date().toISOString();
      const nextCurrent = new Map<string, string>();
      this.db.transaction(() => {
        for (const [id, entry] of Object.entries(links)) {
          const key = accountLinkKey(entry.provider, entry.authIndex);
          // Store only a SHA-256 digest of `id` so raw emails in auth filenames never enter ClickHouse.
          const idHash = entry.key === null ? null : credentialIdHash(id);
          this.statements.upsertAccountLink.run(key, entry.provider, entry.authIndex, idHash, entry.key, now);
          nextCurrent.set(key, entry.key ?? API_KEY_ACCOUNT);
        }
      }).immediate();
      this.currentAuthLinks = nextCurrent;
    }
    if (![...this.accounts.keys()].some((k) => k.startsWith('antigravity:'))) return false;
    const bySession = new Map<string, string>();
    const checkpoints = unattributedAntigravityCheckpoints(this.db);
    for (const { path: file } of checkpoints) {
      const { session } = antigravityLogContext(file);
      if (!session) continue;
      const tokenPath = antigravityOAuthTokenPath(file);
      const email = tokenPath ? await readAntigravityOAuthEmail(tokenPath) : null;
      const authIndex = email ? resolveAccount(email) : null;
      if (authIndex) bySession.set(`agy:${session}`, authIndex);
    }
    if (bySession.size === 0) return false;
    const changed = relinkAntigravityAccounts(
      this.db, bySession, () => this.totalsCache.bumpBucketWatermark(),
      (authIndex) => this.lookupAccountKey('antigravity', authIndex),
    );
    if (changed) {
      this.totalsCache.invalidate();
      this.conversationAccounts.clear();
      this.revise();
    }
    return changed;
  }

  checkpoint(file: string): string | undefined {
    file = clientLogKey(file);
    if (!this.checkpoints.has(file)) this.checkpoints.set(file,
      (this.statements.checkpoint.get(file) as { state: string } | undefined)?.state);
    return this.checkpoints.get(file);
  }

  importEvents(events: (AccountedActivityEvent & Pick<ImportedEvent, 'refill'>)[], checkpoint?: { file: string; state: string }): boolean {
    try {
      const { changed, pruned } = this.db.transaction(() => {
        const changes = () => (this.statements.changes.get() as { n: number }).n;
        const before = events.length ? changes() : 0;
        const batch: ImportBatch = { dirty: new Map(), mutations: 0 };
        const store = ({ refill: _, ...e }: (typeof events)[number]) => { this.appendRequest(e, batch); };
        // Claude logs a line per content block; storing each would delete and rewrite the same request.
        let held: (typeof events)[number] | undefined;
        for (const e of events) {
          // A re-read fills in stored requests; it never brings back cleared ones.
          if (e.refill && !this.statements.identity.get(identityKey(e))) continue;
          const merged = held && mergeClaudeBlocks(held, e);
          if (held && merged && isNewUsage(this.db, held) && isNewUsage(this.db, e)) {
            this.saveSettings(held);
            held = merged;
          } else {
            if (held) store(held);
            held = e;
          }
        }
        if (held) store(held);
        for (const [key, total] of batch.dirty) this.statements.saveTotal.run(key, JSON.stringify(total));
        if (batch.mutations) {
          const watermark = this.totalsCache.bumpBucketWatermark(batch.mutations);
          if (this.appendedBuckets.length) this.appendedWatermark = watermark;
        }
        if (events.length && matchLegacyUsage(this.db, events.map(identityKey))) {
          this.totalsCache.invalidate(); this.revise(); this.totalsCache.bumpBucketWatermark();
        }
        const pruned = events.length > 0 && markExpired(this.db, oldestKeptDay(Date.now(), this.retentionDays()));
        const changed = events.length > 0 && changes() !== before;
        if (changed && events.some((e) => e.costUsd !== undefined || e.uncachedCostUsd !== undefined)) {
          invalidateActivityPrices(this.db);
        }
        if (checkpoint) this.statements.saveCheckpoint.run(checkpoint.file, checkpoint.state);
        return { changed, pruned };
      }).immediate();
      if (checkpoint) this.checkpoints.set(checkpoint.file, checkpoint.state);
      if (pruned) void requestPrune(this.db);
      return changed;
    } catch (e) {
      this.forgetAppends();
      throw e;
    }
  }

  /** Drops what memory holds of appends whose transaction rolled back. */
  forgetAppends(): void {
    this.totalsCache.invalidate();
    this.conversationAccounts.clear();
    this.prunedOn = '';
    this.appendedBuckets = [];
    this.appendedWatermark = 0;
  }

  private appendedBuckets: ActivityBucket[] = [];
  private appendedWatermark = 0;
  get lastAppendBuckets(): readonly ActivityBucket[] { return this.appendedBuckets; }
  get lastAppendWatermark(): number { return this.appendedWatermark; }

  append(event: AccountedActivityEvent): StoredActivityEvent | null {
    return this.appendRequest(event);
  }

  private appendRequest(event: AccountedActivityEvent, batch?: ImportBatch): StoredActivityEvent | null {
    this.appendedBuckets = [];
    this.appendedWatermark = 0;
    // A committed append can lose its reply in a worker crash; preserve its original movedFrom on replay.
    if (event.source !== 'client-log') {
      const existing = this.statements.storedRequest.get(identityKey(event)) as RequestRow | undefined;
      if (existing) {
        const stored = toStored(existing);
        if (stored.source === (event.source ?? 'proxy') && stored.requestId === event.requestId && stored.authIndex === event.authIndex && stored.at === event.at) return stored;
      }
      // Accounted events outlive their retained request rows; acknowledge without resurrecting details.
      if (this.statements.identity.get(identityKey(event))) return null;
    }
    const { costUsd, uncachedCostUsd, requestSettings: _, ...details } = event;
    this.saveSettings(event);
    const knownParent = !event.parentSessionId && event.sessionId ? this.knownParents.get(event.sessionId) ?? null : null;
    const accountKey = event.accountKey ?? this.lookupAccountKey(event.provider, event.authIndex);
    const e = { ...details, ...(accountKey ? { accountKey } : {}), ...normalizeTransport(event), effectiveModel: event.effectiveModel ?? null, reasoningEffort: event.reasoningEffort ?? null,
      parentSessionId: event.parentSessionId ?? knownParent, sessionKind: knownParent ? 'subagent' : event.sessionKind ?? null,
      // Client logs carry timing only when the client measured it (Antigravity's step timestamps).
      latencyMs: event.latencyMs ?? null, ttftMs: event.ttftMs ?? null,
      source: event.source ?? 'proxy', upstreamId: event.upstreamId ?? null, movedFrom: this.movedFrom(event) };
    const accounted = { ...e, costUsd, uncachedCostUsd };
    const day = localDay(Date.parse(e.at));
    let id: number;
    try {
      const write = () => {
        const totals = batch ? batch.totals ??= this.totalsCache.load() : this.totalsCache.load();
        const merge = reconcileUsage(this.db, accounted);
        for (const key of ['upstreamId', 'turnKey', 'thinkingTokens', 'clientVersion', 'settingsHash', 'reasoningEffort', 'parentSessionId', 'sessionKind', 'sessionId'] as const) Object.assign(e, { [key]: accounted[key] ?? null });
        if (accounted.hasThinking !== undefined) Object.assign(e, { hasThinking: accounted.hasThinking });
        if (accounted.workspace !== undefined) Object.assign(e, { workspace: accounted.workspace });
        if (accounted.outcome !== undefined) Object.assign(e, { outcome: accounted.outcome });
        if (merge.removeCounts) {
          this.revise();
          const counts = merge.removeCounts;
          const key = merge.removeKey!;
          const total = totals.get(key);
          if (total) {
            for (const k of Object.keys(counts) as (keyof typeof counts)[]) total[k] -= counts[k];
            this.saveAppendTotal(key, total, batch);
            // An in-place fill re-adds the identity's counts, to a new bucket only when its model changed.
            if (merge.addCounts && merge.addTotal) {
              const addKey = storedTotalKey(merge.addTotal);
              const target = totals.get(addKey) ?? { ...merge.addTotal, ...emptyCounts() };
              addCounts(target, merge.addCounts);
              totals.set(addKey, target);
              this.saveAppendTotal(addKey, target, batch);
            }
          }
        }
        if (merge.skip) return merge.id ?? 0;
        const row = addToTotals(totals, e);
        if (batch) preserveImportedCost(row, accounted);
        const watermark = this.saveAppendTotal(storedTotalKey(row), row, batch);
        const id = Number(this.statements.insertRequest.run(day, e.failed ? 1 : 0, JSON.stringify(e)).lastInsertRowid);
        if (merge.relinkKey) {
          // Reconciliation already recorded the proxy identity with a placeholder row id.
          this.statements.linkIdentity.run(id, identityKey(e));
          this.statements.linkIdentity.run(id, merge.relinkKey);
        } else rememberUsage(this.db, accounted, id, row.start, day);
        if (!batch && matchLegacyUsage(this.db, [identityKey(e)])) {
          this.totalsCache.invalidate(); this.revise();
          this.totalsCache.bumpBucketWatermark();
          return (this.statements.identityRow.get(identityKey(e)) as { row_id: number }).row_id;
        }
        this.appendedBuckets = [toBucket(row)];
        this.appendedWatermark = watermark;
        return id;
      };
      id = batch ? write() : this.db.transaction(write).immediate();
    } catch (err) {
      // The mirror already counted it; reload from the rolled-back table.
      this.totalsCache.invalidate();
      this.appendedBuckets = [];
      this.appendedWatermark = 0;
      throw err;
    }
    if (!batch) {
      const now = Date.now();
      const late = day < oldestKeptDay(now, this.retentionDays());
      if (late || this.prunedOn !== localDay(now)) this.pruneRequests();
    }
    if (e.sessionId) this.conversationAccounts.set(conversationKey(e), e.authIndex);
    return { ...e, id };
  }

  private saveSettings({ settingsHash, requestSettings, at }: ActivityEvent): void {
    if (settingsHash && requestSettings) this.statements.saveSettings.run(settingsHash, JSON.stringify(requestSettings), at);
  }

  private saveAppendTotal(key: string, total: ActivityTotal, batch?: ImportBatch): number {
    if (batch) {
      // Preserve last-touch write order so fresh readers see the same tie order as repeated upserts.
      batch.dirty.delete(key);
      batch.dirty.set(key, total);
      batch.mutations++;
      return 0;
    }
    this.statements.saveTotal.run(key, JSON.stringify(total));
    return this.totalsCache.bumpBucketWatermark();
  }

  /** The conversation's previous account on this model, when this attempt went to another one. */
  private movedFrom(e: ActivityEvent): string | null {
    if (!e.sessionId || !e.authIndex) return null;
    const key = conversationKey(e);
    if (!this.conversationAccounts.has(key)) {
      const row = this.statements.conversation.get(e.sessionId, e.model) as RequestRow | undefined;
      this.conversationAccounts.set(key, row ? toStored(row).authIndex : null);
    }
    const previous = this.conversationAccounts.get(key) ?? null;
    return previous && previous !== e.authIndex ? previous : null;
  }

  /** Hides requests outside the retention setting now; resolves once bounded steps delete them. Their totals stay. */
  prune(): Promise<void> {
    this.prunedOn = localDay(Date.now());
    const previous = pruningBefore(this.db);
    if (!markExpired(this.db, oldestKeptDay(Date.now(), this.retentionDays()))) return Promise.resolve();
    if (previous !== pruningBefore(this.db)) this.revise();
    return requestPrune(this.db);
  }

  clearRelinks(): void {
    this.conversationAccounts.clear();
    this.knownParents.clear();
  }

  close(): void {
    this.clearRelinks();
    this.checkpoints.clear();
    this.currentAuthLinks.clear();
    // The next open may hold an unfinished prune or another file; its first append prunes again.
    this.prunedOn = '';
  }
}
