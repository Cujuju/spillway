import { buildEarlyResetAlert, sameEarlyReset, type EarlyResetKey } from '@shared/earlyResets';
import { spillwayNotice } from '@shared/notice';
import { EventEmitter } from 'node:events';
import type { NoticeInput } from '@cujuju/electron-notices';
import { maskEmails } from '@shared/privacy';
import { resetText } from '@shared/resetTime';
import type { ResetCreditOutcome, UsageSnapshot } from '@shared/types';
import { rollPastResets } from '@shared/usageWindows';
import { earlyResets, stampAccountKeys } from './earlyResetStore';
import { history } from './historyStore';
import { management, ManagementError, UsageRefreshError } from './managementClient';
import { proxy } from './proxySupervisor';
import { resetCreditLog } from './resetCreditLog';
import { getSettings } from './settingsStore';
import { diffUsage, type UsageEvent } from './usageEvents';

const MS_PER_SECOND = 1000;
/** Cooldown between automatic sibling-account refreshes triggered by an early reset on one provider. */
const PEER_PROBE_COOLDOWN_MS = 10 * 60_000;

/** Scoped windows don't drive routing and say nothing about the account, so their notices make no account claim. */
const limitHitBody = (scoped: boolean) => (scoped ? 'No reset time reported.' : 'Switching to the next account.');
const limitResetBody = (scoped: boolean) => (scoped ? '' : 'The account is available again.');

/** The notice for a usage event, or null when its notification is off. */
export function usageNotice(event: UsageEvent): NoticeInput | null {
  const { notifications: n, dashboard } = getSettings();
  // Notifications show on screen, so they honour "Show emails" like the window does.
  const name = (c: { label: string }) => (dashboard.showEmails ? c.label : maskEmails(c.label));
  if (event.kind === 'limitHit' && n.limitHit) {
    return spillwayNotice('limitHit', { target: 'usage', title: `${name(event.credential)}: ${event.windowLabel} limit reached`,
      body: event.resetsAt ? resetText(event.resetsAt, Date.now()) : limitHitBody(event.scoped), short: `${event.windowLabel} limit reached` });
  }
  if (event.kind === 'limitReset' && n.limitReset) {
    return spillwayNotice('limitReset', { target: 'usage', title: `${name(event.credential)}: ${event.windowLabel} limit reset`,
      body: limitResetBody(event.scoped), short: `${event.windowLabel} limit reset` });
  }
  if (event.kind === 'accountSwitched' && n.accountSwitched) {
    return spillwayNotice('accountSwitched', { target: 'usage', title: `${event.provider}: now using ${name(event.to)}`,
      body: event.from ? `Previously ${name(event.from)}.` : '', short: `${event.provider} → ${name(event.to)}` });
  }
  return null;
}

/** A timeout, dropped connection or 5xx can follow a spend; a 4xx precedes it. */
const mayHaveSpent = (err: unknown) => !(err instanceof ManagementError) || err.status >= 500;

class UsagePoller extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  private last: UsageSnapshot | null = null;
  private inFlight = false;
  private pollPending = false;
  private mutations: Promise<void> = Promise.resolve();
  private mutationRevision = 0;
  /** Accounts whose reset was applied, or may have been, and not re-read: authIndex → when the spend ended. */
  private awaitingRefresh = new Map<string, number>();
  /** Early resets already toasted on desktop so repeated polls don't repeat the notice. */
  private notifiedEarlyResets: EarlyResetKey[] = [];
  /** Last timestamp we probed sibling accounts on a provider after detecting an early reset. */
  private lastPeerProbeByProvider = new Map<string, number>();
  lastError: string | null = null;

  latest(): UsageSnapshot | null {
    return this.last;
  }

  /** Quota mutations share one order; live cache reads remain independent. */
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(run);
    this.mutations = result.then(() => undefined, () => undefined);
    return result;
  }

  private acceptMutation(snapshot: UsageSnapshot): UsageSnapshot {
    this.mutationRevision++;
    return this.accept(snapshot);
  }

  /** Flags credits looked up before an unconfirmed spend; only a lookup dated after the spend lifts the flag. */
  private flagAwaitingRefresh(snapshot: UsageSnapshot): UsageSnapshot {
    if (!this.awaitingRefresh.size) return snapshot;
    return { ...snapshot, credentials: snapshot.credentials.map((c) => {
      const spentAt = this.awaitingRefresh.get(c.authIndex);
      if (spentAt === undefined || !c.resetCredits) return c;
      if (Date.parse(c.resetCredits.checkedAt) > spentAt) {
        this.awaitingRefresh.delete(c.authIndex);
        return c;
      }
      return { ...c, resetCredits: { ...c.resetCredits, awaitingRefresh: true } };
    }) };
  }

  private accept(fetched: UsageSnapshot): UsageSnapshot {
    const snapshot = stampAccountKeys(this.flagAwaitingRefresh(rollPastResets(fetched, Date.parse(fetched.fetchedAt))));
    const prev = this.last;
    const hadPrevious = prev !== null;
    this.last = snapshot;
    this.lastError = null;
    history.add(snapshot);
    resetCreditLog.observe(snapshot);
    const samples = history.all();
    const snapshotNow = Date.parse(snapshot.fetchedAt);
    earlyResets.retractRebounded(snapshot, samples, snapshotNow);
    const detectedEarly = earlyResets.detected(snapshot, samples, snapshotNow);
    if (detectedEarly.length) earlyResets.record(detectedEarly, { now: snapshotNow });
    const activeEarly = earlyResets.active(snapshot, samples, snapshotNow);
    const unseenEarly = activeEarly.filter((r) => !this.notifiedEarlyResets.some((seen) => sameEarlyReset(seen, {
      provider: r.provider, accountKey: r.accountKey, windowKey: r.windowKey, resetAt: r.newResetAt, detectedAt: r.detectedAt, inPlace: r.inPlace,
    })));
    const emitEarlyNotice = unseenEarly.length > 0 && hadPrevious && getSettings().notifications.limitReset;
    const earlyResetKeys = emitEarlyNotice
      ? new Set(unseenEarly.map((r) => `${r.credentialId}\0${r.windowKey}`))
      : null;
    for (const event of diffUsage(prev, snapshot)) {
      if (event.kind === 'limitReset' && earlyResetKeys?.has(`${event.credential.id}\0${event.windowKey}`)) continue;
      const notice = usageNotice(event);
      if (notice) this.emit('notice', notice);
    }
    if (unseenEarly.length) {
      this.notifiedEarlyResets = [
        ...this.notifiedEarlyResets,
        ...unseenEarly.map((r) => ({
          provider: r.provider, accountKey: r.accountKey, windowKey: r.windowKey, resetAt: r.newResetAt,
          ...(r.inPlace ? { detectedAt: r.detectedAt, inPlace: true } : {}),
        })),
      ].slice(-50);
      if (emitEarlyNotice) {
        const alert = buildEarlyResetAlert(unseenEarly);
        if (alert) {
          this.emit('notice', spillwayNotice('limitReset', { target: 'usage', title: alert.title, body: alert.body, short: alert.title }));
        }
      }
      if (hadPrevious) this.probeSiblingAccounts(snapshot, unseenEarly, snapshotNow);
    }
    this.emit('snapshot', snapshot);
    return snapshot;
  }

  /** Immediately refreshes idle/exhausted sibling accounts on the same provider so platform-wide resets aren't delayed 15m. */
  private probeSiblingAccounts(snapshot: UsageSnapshot, detected: readonly { provider: string; credentialId: string }[], now: number): void {
    const detectedCredIds = new Set(detected.map((r) => r.credentialId));
    const providers = new Set(detected.map((r) => r.provider));
    for (const provider of providers) {
      const lastProbe = this.lastPeerProbeByProvider.get(provider) ?? 0;
      if (now - lastProbe < PEER_PROBE_COOLDOWN_MS) continue;
      const siblings = snapshot.credentials.filter((c) =>
        c.provider === provider && !c.disabled && !c.apiKey && c.canRefresh && !detectedCredIds.has(c.id),
      );
      if (!siblings.length) continue;
      this.lastPeerProbeByProvider.set(provider, now);
      for (const sibling of siblings) {
        void this.refresh(sibling.authIndex).catch(() => undefined);
      }
    }
  }

  async poll(): Promise<UsageSnapshot | null> {
    if (!proxy.isRunning()) return this.last;
    if (this.inFlight) {
      this.pollPending = true;
      return this.last;
    }
    this.inFlight = true;
    const revision = this.mutationRevision;
    try {
      const snapshot = await management.usage();
      if (revision !== this.mutationRevision) {
        this.pollPending = true;
        return this.last;
      }
      return this.accept(snapshot);
    } catch (err) {
      if (revision !== this.mutationRevision) {
        this.pollPending = true;
        return this.last;
      }
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emit('error', this.lastError);
      return this.last;
    } finally {
      this.inFlight = false;
      if (this.pollPending) {
        this.pollPending = false;
        void this.poll();
      }
    }
  }

  /** Asks the proxy to re-read usage from the providers, then publishes the result. */
  async refresh(authIndex?: string, options?: { reportError?: boolean }): Promise<UsageSnapshot | null> {
    if (!proxy.isRunning()) return this.last;
    return this.enqueue(async () => {
      try {
        return this.acceptMutation(await management.refreshUsage(authIndex));
      } catch (err) {
        if (err instanceof UsageRefreshError) this.acceptMutation(err.snapshot);
        if (options?.reportError) {
          this.lastError = err instanceof Error ? err.message : String(err);
          this.emit('error', this.lastError);
        }
        throw err;
      }
    });
  }

  /** Spends one of a Codex or Claude account's reset credits, then publishes the usage that follows. */
  async useResetCredit(authIndex: string, grantId?: string): Promise<ResetCreditOutcome> {
    return this.enqueue(async () => {
      // Looked up before the spend: its snapshot may drop the account.
      const credential = this.latest()?.credentials.find((c) => c.authIndex === authIndex);
      if (!credential) throw new Error('Account not found');
      if (credential.provider === 'claude' && (typeof grantId !== 'string' || !grantId.trim())) throw new Error('Choose a reset type first');
      if (this.awaitingRefresh.has(authIndex)) throw new Error('The last reset on this account was not re-read yet. Try again after the next usage lookup.');
      if (!proxy.isRunning()) throw new Error('Start the proxy first');
      try {
        const { outcome, snapshot } = await management.useResetCredit(authIndex, grantId);
        resetCreditLog.use(credential, grantId, outcome, null);
        this.acceptMutation(snapshot);
        return outcome;
      } catch (err) {
        const outcome = err instanceof UsageRefreshError ? err.outcome ?? null : null;
        resetCreditLog.use(credential, grantId, outcome, err instanceof Error ? err.message : String(err));
        // The held credits on screen predate the spend; a repeat could spend another (Codex redeems by fresh ID).
        const locked = outcome === 'reset' || (outcome === null && mayHaveSpent(err));
        if (locked) this.awaitingRefresh.set(authIndex, Date.now());
        if (err instanceof UsageRefreshError) this.acceptMutation(err.snapshot);
        else if (locked && this.last) {
          this.last = this.flagAwaitingRefresh(this.last);
          this.emit('snapshot', this.last);
        }
        throw err;
      }
    });
  }

  /** Starts an account's 5-hour window now, then publishes the usage that follows. */
  async startWindow(authIndex: string, model: string): Promise<void> {
    if (!proxy.isRunning()) throw new Error('Start the proxy first');
    await this.enqueue(async () => { this.acceptMutation(await management.startWindow(authIndex, model)); });
  }

  start(): void {
    this.stop();
    void this.poll();
    this.timer = setInterval(() => void this.poll(), getSettings().dashboard.refreshIntervalSeconds * MS_PER_SECOND);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export const usage = new UsagePoller();
