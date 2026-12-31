import { earlyResetCollapseId, MAX_DISMISSED_EARLY_RESETS, sameEarlyReset, type EarlyResetAlert, type EarlyResetKey } from '@shared/earlyResets';
import type { MobilePushTokenRequest } from '@shared/mobileCompanion';
import { ACTIVITY_ORIGIN, DEFAULT_ACTIVITY_RELAY_URL, MAX_PROVIDER_ORDER, normalizeActivityRelayUrl, quotaActivityContent, type QuotaActivityStyle } from '@shared/mobileQuotaActivity';
import { earlyResets } from './earlyResetStore';
import { mobileQuotaSnapshot } from './mobileData';
import { logLiveActivity } from './liveActivityLog';
import { hostRuntime } from './runtime';
import { getSecrets, getSettings, setMobileActivities, setMobilePushTokens, type LiveActivityRestart, type StoredMobilePushToken } from './settingsStore';
import { usage } from './usagePoller';

/** `startToken` starts the next activity, tagged with `origin`. `startedAt` (Unix seconds, from the attributes) starts iOS's lifetime clock. */
interface Registration { id: string; token: string; hidden: string[]; providerOrder?: string[]; style?: QuotaActivityStyle; sandbox?: boolean; startToken?: string; origin?: string; startedAt?: number }
type Snapshot = Awaited<ReturnType<typeof mobileQuotaSnapshot>>;
interface Entry {
  registration: Registration;
  phoneId: string | null;
  isAuthorized: () => boolean;
  controller: AbortController;
  expires: number;
  restart?: LiveActivityRestart;
  /** A failed end or start push waits until then. */
  nextStartAt?: number;
  last?: { bars: string; earlyResetKeys: EarlyResetKey[]; quotaTime: number | null; sentAt: number };
  sending?: Promise<unknown>;
}
/** iOS ends an activity this long after it starts, then leaves it on the Lock Screen for up to 4 hours. */
const ACTIVITY_LIFETIME_MS = 8 * 60 * 60 * 1000;
const RELAY_TIMEOUT_MS = 15_000;
const REGISTER_TIMEOUT_MS = 10_000; // Leave time to respond before the phone's 15-second deadline.
const TIMESTAMP_REFRESH_MS = 15 * 60 * 1000;
/** Exceeds 1 second so the relay's integer-second aps.timestamp advances past an uncertain push. */
const RECOVERY_TIMESTAMP_GAP_MS = 1_500;
/** A failed start push waits this long, so a relay outage costs one attempt per interval rather than one per usage poll. */
const START_RETRY_MS = 5 * 60 * 1000;
/** The desktop ends the activity this long before iOS does: room for one retry of a failed end push. */
const RETIRE_LEAD_MS = 2 * START_RETRY_MS;
const MS_PER_SECOND = 1000;
const HEX_TOKEN = /^(?:[0-9a-f]{2}){1,512}$/;

function resolveRelayEndpoint(): string {
  const override = process.env.SPILLWAY_ACTIVITY_RELAY_URL?.trim();
  const raw = override || getSettings().mobile.activityRelayUrl || DEFAULT_ACTIVITY_RELAY_URL;
  const endpoint = normalizeActivityRelayUrl(raw);
  if (!endpoint) throw new Error('Live Activity relay URL must be an HTTPS URL.');
  return endpoint;
}

function resolvePushEndpoint(): string {
  const activityUrl = new URL(resolveRelayEndpoint());
  activityUrl.pathname = '/v1/push';
  return activityUrl.toString();
}

function hasNewEarlyReset(prev: readonly EarlyResetKey[] | undefined, next: EarlyResetAlert | null | undefined): boolean {
  if (!next?.items.length) return false;
  if (!prev?.length) return true;
  return next.items.some((item) => !prev.some((old) => sameEarlyReset(old, item)));
}

/** Restored registrations stay authorized while their phone (or legacy access, for null) stays paired. */
function paired(phoneId: string | null): boolean {
  const secrets = getSecrets();
  if (!secrets.mobileAccess) return false;
  return phoneId === null ? !secrets.mobileLegacyRevoked : (secrets.mobilePhones ?? []).some((phone) => phone.id === phoneId);
}

export function mobileActivityPush() {
  const activities = new Map<string, Entry>();
  const candidates = new Map<string, Entry>();
  const pushTokens = new Map<string, StoredMobilePushToken>();
  /** Per-phone early-reset items already delivered via standard APNs push, persisted to avoid repeat buzzes across restarts. */
  const notifiedPushItems = new Map<string, EarlyResetKey[]>();
  /** Per-phone early-reset items already alerted via Live Activity, persisted so restarts/8h rotations update silently. */
  const notifiedActivityItems = new Map<string, EarlyResetKey[]>();
  const minSendAtByToken = new Map<string, number>();
  const shutdown = new AbortController();
  let pending = Promise.resolve();
  let wakeTimer: NodeJS.Timeout | undefined;
  const phoneKey = (phoneId: string | null) => phoneId ?? '__legacy__';

  function mergeNotified(existing: readonly EarlyResetKey[] | undefined, incoming: readonly EarlyResetKey[]): EarlyResetKey[] {
    const out = [...(existing ?? [])];
    for (const item of incoming) {
      if (!out.some((old) => sameEarlyReset(old, item))) out.push(item);
    }
    return out.slice(-MAX_DISMISSED_EARLY_RESETS);
  }

  // Survives restarts and updates: pushes resume on the next usage snapshot without the phone registering again.
  const stored = getSecrets().mobileActivities ?? [];
  for (const { id, token, hidden, providerOrder, style, sandbox, startToken, origin, phoneId, expires, restart, notifiedEarlyResets } of stored) {
    if (!paired(phoneId) || (expires <= Date.now() && !startToken)) {
      logLiveActivity('removed', id, paired(phoneId) ? 'expired' : 'unpaired');
      continue;
    }
    if (notifiedEarlyResets?.length) {
      const pKey = phoneKey(phoneId);
      notifiedActivityItems.set(pKey, mergeNotified(notifiedActivityItems.get(pKey), notifiedEarlyResets));
    }
    activities.set(id, { registration: { id, token, hidden, providerOrder, style, sandbox, startToken, origin }, phoneId, isAuthorized: () => paired(phoneId), controller: new AbortController(), expires, restart });
    logLiveActivity('restored', id);
  }
  const storedPushTokens = getSecrets().mobilePushTokens ?? [];
  for (const entry of storedPushTokens) {
    if (!paired(entry.phoneId)) continue;
    const pKey = phoneKey(entry.phoneId);
    pushTokens.set(pKey, entry);
    if (entry.notified?.length) notifiedPushItems.set(pKey, entry.notified.slice(-MAX_DISMISSED_EARLY_RESETS));
  }

  function persistPushTokens() {
    const saved = [...pushTokens.entries()].map(([key, entry]) => {
      const notified = notifiedPushItems.get(key);
      return { phoneId: entry.phoneId, token: entry.token, sandbox: entry.sandbox, ...(notified?.length ? { notified } : {}) };
    });
    setMobilePushTokens(saved).catch((error: unknown) => console.error('[live-activity] could not save push tokens:', error));
  }
  if (pushTokens.size < storedPushTokens.length) persistPushTokens();

  function persist() {
    const saved = [...activities.values()].map(({ registration: { id, token, hidden, providerOrder, style, sandbox, startToken, origin }, phoneId, expires, restart }) => {
      const notified = notifiedActivityItems.get(phoneKey(phoneId));
      return { id, token, hidden, ...(providerOrder?.length ? { providerOrder } : {}), ...(style === 'bands' ? { style } : {}), sandbox: sandbox === true, startToken, origin, phoneId, expires, restart, ...(notified?.length ? { notifiedEarlyResets: notified } : {}) };
    });
    setMobileActivities(saved).catch((error: unknown) => console.error('[live-activity] could not save registrations:', error));
    scheduleWake();
  }
  if (activities.size < stored.length) persist();
  scheduleWake();

  /** When the entry next needs a push that a usage snapshot may not trigger in time (polls can be an hour apart). Fixed, never "now". */
  function wakeAt(entry: Entry): number | undefined {
    if (entry.restart === 'sent') return undefined;
    if (entry.restart === 'due' && !entry.registration.startToken) return entry.expires;
    // An owed push not yet attempted (restored from disk) is due from the start of time.
    return entry.restart ? entry.nextStartAt ?? 0 : entry.expires - RETIRE_LEAD_MS;
  }

  /** Times due before `refreshedAt` wait for the next snapshot, so a failing refresh can't spin. No snapshot yet: no wake (empty card). */
  function scheduleWake(refreshedAt?: number, minDelay = 0) {
    clearTimeout(wakeTimer);
    if (shutdown.signal.aborted || !usage.latest()) return;
    const now = Date.now();
    const times = [...activities].filter(([id]) => !candidates.has(id)).map(([, entry]) => wakeAt(entry))
      .filter((time): time is number => time !== undefined && (refreshedAt === undefined || time > refreshedAt));
    if (!times.length) return;
    wakeTimer = setTimeout(refresh, Math.max(minDelay, Math.min(...times) - now));
    wakeTimer.unref();
  }

  function checkAuthorization(entry: Entry) {
    shutdown.signal.throwIfAborted();
    entry.controller.signal.throwIfAborted();
    if (!entry.isAuthorized()) throw new Error('Live Activity authorization revoked.');
  }

  function delay(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return; }
      const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function deliver(entry: Entry, snapshot: Snapshot, signal?: AbortSignal, pushDelivered = false) {
    checkAuthorization(entry);
    signal?.throwIfAborted();
    const { id, hidden, providerOrder, style, token, sandbox } = entry.registration;
    const content = quotaActivityContent(snapshot, hidden, providerOrder, style, snapshot.earlyReset);
    const bars = JSON.stringify({ providers: content.providers, style: content.style ?? 'bars', earlyReset: content.earlyReset ?? null });
    const last = entry.last;
    if (last?.bars === bars && (last.quotaTime === content.quotaTime || Date.now() - last.sentAt < TIMESTAMP_REFRESH_MS)) return content;
    const minSendAt = minSendAtByToken.get(token);
    if (minSendAt) {
      await delay(minSendAt - Date.now(), signal ?? AbortSignal.any([shutdown.signal, entry.controller.signal]));
      checkAuthorization(entry);
      signal?.throwIfAborted();
    }
    const pKey = phoneKey(entry.phoneId);
    const seenActivity = notifiedActivityItems.get(pKey) ?? last?.earlyResetKeys;
    const alert = hasNewEarlyReset(seenActivity, content.earlyReset) && content.earlyReset
      ? { title: content.earlyReset.title, body: content.earlyReset.body, ...(pushDelivered ? { sound: false } : {}) }
      : undefined;
    const endpoint = resolveRelayEndpoint();
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error',
      signal: signal ?? AbortSignal.any([shutdown.signal, entry.controller.signal, AbortSignal.timeout(RELAY_TIMEOUT_MS)]),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, sandbox: sandbox === true, content, ...(alert ? { alert } : {}) }),
    }).catch((error: unknown) => {
      logLiveActivity('failed', id, error instanceof Error ? error.name : 'error');
      throw error;
    });
    logLiveActivity(response.ok ? (alert ? 'delivered-early-reset' : 'delivered') : 'failed', id, String(response.status));
    if (response.status === 410 && activities.get(id) === entry) ended(id, entry, 'ended');
    if (!response.ok) throw new Error('Live Activity delivery failed.');
    if (minSendAtByToken.get(token) === minSendAt) minSendAtByToken.delete(token);
    entry.last = { bars, earlyResetKeys: content.earlyReset?.items ?? [], quotaTime: content.quotaTime, sentAt: Date.now() };
    if (alert && content.earlyReset?.items.length) {
      notifiedActivityItems.set(pKey, mergeNotified(notifiedActivityItems.get(pKey), content.earlyReset.items));
      if (activities.get(id) === entry) persist();
    }
    return content;
  }

  /** Sends a standard APNs alert push to every registered paired phone when a new early reset arrives; returns phone keys where push succeeded so Live Activity avoids double-chiming. */
  async function deliverEarlyResetPushes(alert: EarlyResetAlert | null | undefined): Promise<Set<string>> {
    const delivered = new Set<string>();
    if (!alert?.items.length || !pushTokens.size) return delivered;
    let endpoint: string;
    try { endpoint = resolvePushEndpoint(); } catch { return delivered; }
    for (const [key, entry] of [...pushTokens]) {
      if (!paired(entry.phoneId)) {
        pushTokens.delete(key);
        notifiedPushItems.delete(key);
        persistPushTokens();
        continue;
      }
      const seen = notifiedPushItems.get(key) ?? [];
      if (!hasNewEarlyReset(seen, alert)) continue;
      try {
        const response = await fetch(endpoint, {
          method: 'POST', redirect: 'error',
          signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(RELAY_TIMEOUT_MS)]),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token: entry.token,
            sandbox: entry.sandbox,
            title: alert.title,
            body: alert.body,
            category: 'EARLY_RESET',
            collapseId: earlyResetCollapseId(alert),
            data: { earlyResets: alert.items },
          }),
        });
        if (pushTokens.get(key) !== entry) continue;
        logLiveActivity(response.ok ? 'push-delivered' : 'push-failed', key, String(response.status));
        if (response.status === 410) {
          pushTokens.delete(key);
          notifiedPushItems.delete(key);
          persistPushTokens();
        } else if (response.ok) {
          notifiedPushItems.set(key, mergeNotified(seen, alert.items));
          persistPushTokens();
          delivered.add(key);
        }
      } catch (error) {
        logLiveActivity('push-failed', key, error instanceof Error ? error.name : 'error');
      }
    }
    return delivered;
  }

  function remove(entries: Map<string, Entry>, key: string, entry: Entry, reason: string) {
    entries.delete(key);
    minSendAtByToken.delete(entry.registration.token);
    entry.controller.abort();
    if (entries !== activities) return;
    logLiveActivity('removed', key, reason);
    persist();
  }

  /**
   * The activity ended (`due`: iOS ended or the user dismissed it) or nears iOS's limit (`retire`).
   * Owe a restart when the phone gave a start token, else forget it.
   */
  function ended(id: string, entry: Entry, reason: string, restart: 'retire' | 'due' = 'due') {
    if (!entry.registration.startToken) return remove(activities, id, entry, reason);
    entry.restart = restart;
    entry.last = undefined;
    logLiveActivity(restart === 'retire' ? 'retire-due' : 'restart-due', id, reason);
    persist();
  }

  function post(id: string, entry: Entry, event: string, body: object) {
    return fetch(resolveRelayEndpoint(), {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([shutdown.signal, entry.controller.signal, AbortSignal.timeout(RELAY_TIMEOUT_MS)]),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).catch((error: unknown) => {
      logLiveActivity(`${event}-failed`, id, error instanceof Error ? error.name : 'error');
      throw error;
    });
  }

  /** A retiring activity is ended and dismissed first, so the started one never sits beside it frozen. */
  async function start(id: string, entry: Entry, snapshot: Snapshot) {
    const { token, hidden, providerOrder, style, sandbox, origin } = entry.registration;
    if ((entry.nextStartAt ?? 0) > Date.now()) return;
    entry.nextStartAt = Date.now() + START_RETRY_MS;
    const content = quotaActivityContent(snapshot, hidden, providerOrder, style, snapshot.earlyReset);
    if (entry.restart === 'retire') {
      const ending = await post(id, entry, 'end', { token, sandbox: sandbox === true, end: true, content });
      if (activities.get(id) !== entry) return;
      // 410: iOS already ended it, so there is nothing left to dismiss.
      if (!ending.ok && ending.status !== 410) return logLiveActivity('end-failed', id, String(ending.status));
      entry.restart = 'due';
      logLiveActivity('retired', id, String(ending.status));
      persist();
    }
    const { startToken } = entry.registration;
    const response = await post(id, entry, 'start', { token: startToken, sandbox: sandbox === true, start: true, origin, content });
    if (activities.get(id) !== entry) return;
    if (response.status === 410 && entry.registration.startToken === startToken) {
      entry.registration.startToken = undefined;
      entry.nextStartAt = undefined;
      entry.expires = Date.now() + ACTIVITY_LIFETIME_MS;
      persist();
    }
    if (!response.ok) return logLiveActivity('start-failed', id, String(response.status));
    entry.nextStartAt = undefined;
    entry.restart = 'sent';
    entry.expires = Date.now() + ACTIVITY_LIFETIME_MS;
    logLiveActivity('started', id, String(response.status));
    persist();
  }

  async function refreshEntry(id: string, entry: Entry, snapshot: Snapshot, pushedPhones: ReadonlySet<string>) {
    if (activities.get(id) !== entry || candidates.has(id)) return;
    if (!entry.isAuthorized()) return remove(activities, id, entry, 'unpaired');
    // A start the phone never registered was refused (another desktop's, or ended); retrying would only alert it again.
    if (entry.restart === 'sent') return entry.expires <= Date.now() ? remove(activities, id, entry, 'start-unanswered') : undefined;
    if (entry.restart === 'due' && !entry.registration.startToken) {
      return entry.expires <= Date.now() ? remove(activities, id, entry, 'start-rejected') : undefined;
    }
    if (!entry.restart && entry.expires - RETIRE_LEAD_MS <= Date.now()) ended(id, entry, 'expiring', 'retire');
    if (activities.get(id) !== entry) return;
    // Tracked so a same-ID registration waits for the end and start pushes too.
    const sending = (entry.restart ? start(id, entry, snapshot) : deliver(entry, snapshot, undefined, pushedPhones.has(phoneKey(entry.phoneId))))
      .finally(() => { if (entry.sending === sending) entry.sending = undefined; });
    entry.sending = sending;
    return sending;
  }

  function refresh() {
    if (!activities.size && !pushTokens.size) return;
    let refreshedAt = Date.now();
    let readFailed = false;
    pending = pending.then(async () => {
      refreshedAt = Date.now();
      const entries = [...activities];
      if (!entries.length && !pushTokens.size) return;
      const snapshot = await mobileQuotaSnapshot();
      const pushedPhones = await deliverEarlyResetPushes(snapshot.earlyReset);
      if (entries.length) await Promise.allSettled(entries.map(([id, entry]) => refreshEntry(id, entry, snapshot, pushedPhones)));
    }).catch(() => { readFailed = true; })
      // A failed quota read retries due work after START_RETRY_MS rather than waiting for the next poll.
      .finally(() => readFailed ? scheduleWake(undefined, START_RETRY_MS) : scheduleWake(refreshedAt));
  }

  function updateStartToken(phoneId: string | null, startToken: string) {
    let changed = false;
    let retry = false;
    for (const entries of [activities, candidates]) {
      for (const [id, entry] of entries) {
        if (entry.phoneId !== phoneId || entry.registration.startToken === startToken) continue;
        const restartDue = entry.restart === 'due';
        entry.registration.startToken = startToken;
        if (restartDue) entry.nextStartAt = undefined;
        if (entries !== activities) continue;
        changed = true;
        retry ||= restartDue;
        logLiveActivity('start-token-received', id);
      }
    }
    if (changed) persist();
    // Queue behind any in-flight push whose refresh would otherwise clear the wake.
    if (retry && usage.latest()) refresh();
  }

  usage.on('snapshot', refresh);
  const offEarlyResets = earlyResets.onChange(() => refresh());
  const offEarlyResetRecords = earlyResets.onRecordsChange(() => refresh());
  // Timers pause while the computer sleeps; re-arm from the wall clock.
  const offResume = hostRuntime().onResume(() => scheduleWake());
  return {
    registerPushToken(payload: MobilePushTokenRequest, phoneId: string | null, isAuthorized: () => boolean) {
      if (!isAuthorized()) throw new Error('Push token authorization revoked.');
      const key = phoneKey(phoneId);
      if (payload.token === null) {
        if (pushTokens.delete(key)) {
          notifiedPushItems.delete(key);
          persistPushTokens();
        }
        return;
      }
      if (typeof payload.token !== 'string' || !HEX_TOKEN.test(payload.token)) {
        throw new Error('Invalid push token.');
      }
      const next: StoredMobilePushToken = { phoneId, token: payload.token, sandbox: payload.sandbox === true };
      const existing = pushTokens.get(key);
      if (existing && existing.token === next.token && existing.sandbox === next.sandbox) return;
      pushTokens.set(key, next);
      persistPushTokens();
      logLiveActivity('push-token-registered', key);
      if (usage.latest()) refresh();
    },
    async register(registration: Registration | { end: true } | { startToken: string }, phoneId: string | null, isAuthorized: () => boolean, signal?: AbortSignal) {
      // The phone's "End Live Activity": stop updates and restarts for that phone.
      if ('end' in registration) {
        if (registration.end !== true || !isAuthorized()) throw new Error('Invalid Live Activity registration.');
        for (const entries of [activities, candidates]) {
          for (const [key, entry] of entries) if (entry.phoneId === phoneId) remove(entries, key, entry, 'ended-by-phone');
        }
        return null;
      }
      if (!('id' in registration)) {
        const { startToken } = registration;
        if (typeof startToken !== 'string' || !HEX_TOKEN.test(startToken) || !isAuthorized()) throw new Error('Invalid Live Activity registration.');
        updateStartToken(phoneId, startToken);
        return null;
      }
      const { id, token, hidden, providerOrder, style, startToken, origin, startedAt } = registration;
      if (typeof id !== 'string' || !id.length || id.length > 128 || typeof token !== 'string' ||
        !HEX_TOKEN.test(token) || !Array.isArray(hidden) || !hidden.every((v) => typeof v === 'string') ||
        (providerOrder !== undefined && (!Array.isArray(providerOrder) || providerOrder.length > MAX_PROVIDER_ORDER || !providerOrder.every((v) => typeof v === 'string'))) ||
        (style !== undefined && style !== 'bars' && style !== 'bands') ||
        (startToken !== undefined && (typeof startToken !== 'string' || !HEX_TOKEN.test(startToken))) ||
        (origin !== undefined && (typeof origin !== 'string' || !ACTIVITY_ORIGIN.test(origin))) ||
        (startedAt !== undefined && (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || startedAt <= 0))) {
        throw new Error('Invalid Live Activity registration.');
      }
      // The start token is the phone's, so it applies even when this registration is refused or fails.
      if (startToken !== undefined && isAuthorized()) updateStartToken(phoneId, startToken);
      if (candidates.has(id)) throw new Error('Live Activity registration already in progress.');
      const previous = activities.get(id);
      // Push-started activities may register hours late, so count from `startedAt`, capped at now.
      // Re-registering the same activity never extends its expiry (phone clocks can run ahead).
      const started = startedAt !== undefined ? Math.floor(Math.min(startedAt * MS_PER_SECOND, Date.now())) : Date.now();
      const expires = Math.min(started + ACTIVITY_LIFETIME_MS, previous && !previous.restart ? previous.expires : Infinity);
      const entry: Entry = { registration, phoneId, isAuthorized, controller: new AbortController(), expires };
      checkAuthorization(entry);
      signal?.throwIfAborted();
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(new DOMException('Live Activity registration timed out.', 'TimeoutError')), REGISTER_TIMEOUT_MS);
      const registerSignal = AbortSignal.any([shutdown.signal, entry.controller.signal, deadline.signal, ...(signal ? [signal] : [])]);
      let onAbort!: () => void;
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(registerSignal.reason);
        registerSignal.addEventListener('abort', onAbort, { once: true });
      });
      const wait = <T>(result: T | Promise<T>) => Promise.race([result, aborted]);
      candidates.set(id, entry);
      let attempted = false;
      try {
        // An older refresh must finish before the new selection is sent.
        await wait(previous?.sending?.catch(() => undefined));
        registerSignal.throwIfAborted();
        // Mid-restart, the same activity keeps its owed end or start push and their deadlines.
        const latest = activities.get(id);
        if (latest?.restart) Object.assign(entry, { restart: latest.restart, expires: latest.expires, nextStartAt: latest.nextStartAt });
        const snapshot = await wait(mobileQuotaSnapshot());
        attempted = true;
        const content = await wait(deliver(entry, snapshot, registerSignal));
        checkAuthorization(entry);
        registerSignal.throwIfAborted();
        activities.set(id, entry);
        previous?.controller.abort();
        logLiveActivity('registered', id);
        // The phone keeps one activity; a new one (often one this desktop started) replaces the rest.
        for (const [key, other] of activities) if (key !== id && other.phoneId === phoneId) remove(activities, key, other, 'replaced');
        persist();
        return content;
      } catch (error) {
        if (attempted) {
          const until = Math.max(minSendAtByToken.get(token) ?? 0, Date.now() + RECOVERY_TIMESTAMP_GAP_MS);
          minSendAtByToken.set(token, until);
          setTimeout(() => { if (minSendAtByToken.get(token) === until) minSendAtByToken.delete(token); }, until - Date.now()).unref();
          if (previous && activities.get(id) === previous && previous.registration.token === token) previous.last = undefined;
        }
        throw error;
      } finally {
        clearTimeout(timer);
        registerSignal.removeEventListener('abort', onAbort);
        if (candidates.get(id) === entry) candidates.delete(id);
        scheduleWake();
      }
    },
    revoke(phoneId: string | null) {
      for (const entries of [activities, candidates]) {
        for (const [key, entry] of entries) {
          if (entry.phoneId === phoneId) remove(entries, key, entry, 'revoked');
        }
      }
      const key = phoneKey(phoneId);
      notifiedActivityItems.delete(key);
      if (pushTokens.delete(key)) {
        notifiedPushItems.delete(key);
        persistPushTokens();
      }
    },
    close() { usage.off('snapshot', refresh); offEarlyResets(); offEarlyResetRecords(); offResume(); shutdown.abort(); clearTimeout(wakeTimer); activities.clear(); candidates.clear(); pushTokens.clear(); notifiedPushItems.clear(); notifiedActivityItems.clear(); minSendAtByToken.clear(); },
  };
}
