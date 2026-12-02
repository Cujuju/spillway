import { DEFAULT_ACTIVITY_RELAY_URL, normalizeActivityRelayUrl, quotaActivityContent } from '@shared/mobileQuotaActivity';
import { mobileQuotaSnapshot } from './mobileData';
import { logLiveActivity } from './liveActivityLog';
import { getSecrets, getSettings, setMobileActivities } from './settingsStore';
import { usage } from './usagePoller';

interface Registration { id: string; token: string; hidden: string[]; sandbox?: boolean }
type Snapshot = Awaited<ReturnType<typeof mobileQuotaSnapshot>>;
interface Entry {
  registration: Registration;
  phoneId: string | null;
  isAuthorized: () => boolean;
  controller: AbortController;
  expires: number;
  last?: { bars: string; quotaTime: number | null; sentAt: number };
  sending?: Promise<unknown>;
}
const ACTIVITY_LIFETIME_MS = 8 * 60 * 60 * 1000;
const RELAY_TIMEOUT_MS = 15_000;
const REGISTER_TIMEOUT_MS = 10_000; // Leave time to respond before the phone's 15-second deadline.
const TIMESTAMP_REFRESH_MS = 15 * 60 * 1000;
/** Exceeds 1 second so the relay's integer-second aps.timestamp advances past an uncertain push. */
const RECOVERY_TIMESTAMP_GAP_MS = 1_500;

function resolveRelayEndpoint(): string {
  const override = process.env.SPILLWAY_ACTIVITY_RELAY_URL?.trim();
  const raw = override || getSettings().mobile.activityRelayUrl || DEFAULT_ACTIVITY_RELAY_URL;
  const endpoint = normalizeActivityRelayUrl(raw);
  if (!endpoint) throw new Error('Live Activity relay URL must be an HTTPS URL.');
  return endpoint;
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
  const minSendAtByToken = new Map<string, number>();
  const shutdown = new AbortController();
  let pending = Promise.resolve();

  // Survives restarts and updates: pushes resume on the next usage snapshot without the phone registering again.
  const stored = getSecrets().mobileActivities ?? [];
  for (const { id, token, hidden, sandbox, phoneId, expires } of stored) {
    if (expires <= Date.now() || !paired(phoneId)) {
      logLiveActivity('removed', id, expires <= Date.now() ? 'expired' : 'unpaired');
      continue;
    }
    activities.set(id, { registration: { id, token, hidden, sandbox }, phoneId, isAuthorized: () => paired(phoneId), controller: new AbortController(), expires });
    logLiveActivity('restored', id);
  }

  function persist() {
    const saved = [...activities.values()].map(({ registration: { id, token, hidden, sandbox }, phoneId, expires }) =>
      ({ id, token, hidden, sandbox: sandbox === true, phoneId, expires }));
    setMobileActivities(saved).catch((error: unknown) => console.error('[live-activity] could not save registrations:', error));
  }
  if (activities.size < stored.length) persist();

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

  async function deliver(entry: Entry, snapshot: Snapshot, signal?: AbortSignal) {
    checkAuthorization(entry);
    signal?.throwIfAborted();
    const { id, hidden, token, sandbox } = entry.registration;
    const content = quotaActivityContent(snapshot, hidden);
    const bars = JSON.stringify(content.providers);
    const last = entry.last;
    if (last?.bars === bars && (last.quotaTime === content.quotaTime || Date.now() - last.sentAt < TIMESTAMP_REFRESH_MS)) return content;
    const minSendAt = minSendAtByToken.get(token);
    if (minSendAt) {
      await delay(minSendAt - Date.now(), signal ?? AbortSignal.any([shutdown.signal, entry.controller.signal]));
      checkAuthorization(entry);
      signal?.throwIfAborted();
    }
    const endpoint = resolveRelayEndpoint();
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error',
      signal: signal ?? AbortSignal.any([shutdown.signal, entry.controller.signal, AbortSignal.timeout(RELAY_TIMEOUT_MS)]),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, sandbox: sandbox === true, content }),
    }).catch((error: unknown) => {
      logLiveActivity('failed', id, error instanceof Error ? error.name : 'error');
      throw error;
    });
    logLiveActivity(response.ok ? 'delivered' : 'failed', id, String(response.status));
    if (response.status === 410 && activities.get(id) === entry) remove(activities, id, entry, 'ended');
    if (!response.ok) throw new Error('Live Activity delivery failed.');
    if (minSendAtByToken.get(token) === minSendAt) minSendAtByToken.delete(token);
    entry.last = { bars, quotaTime: content.quotaTime, sentAt: Date.now() };
    return content;
  }

  function remove(entries: Map<string, Entry>, key: string, entry: Entry, reason: string) {
    entries.delete(key);
    minSendAtByToken.delete(entry.registration.token);
    entry.controller.abort();
    if (entries !== activities) return;
    logLiveActivity('removed', key, reason);
    persist();
  }

  async function refreshEntry(id: string, entry: Entry, snapshot: Snapshot) {
    if (activities.get(id) !== entry || candidates.has(id)) return;
    if (entry.expires <= Date.now()) return remove(activities, id, entry, 'expired');
    if (!entry.isAuthorized()) return remove(activities, id, entry, 'unpaired');
    entry.sending = deliver(entry, snapshot).finally(() => { entry.sending = undefined; });
    return entry.sending;
  }

  function refresh() {
    if (!activities.size) return;
    pending = pending.then(async () => {
      const entries = [...activities];
      if (!entries.length) return;
      const snapshot = await mobileQuotaSnapshot();
      await Promise.allSettled(entries.map(([id, entry]) => refreshEntry(id, entry, snapshot)));
    }).catch(() => undefined);
  }
  usage.on('snapshot', refresh);
  return {
    async register(registration: Registration, phoneId: string | null, isAuthorized: () => boolean, signal?: AbortSignal) {
      const { id, token, hidden } = registration;
      if (typeof id !== 'string' || !id.length || id.length > 128 || typeof token !== 'string' ||
        !/^(?:[0-9a-f]{2}){1,512}$/.test(token) || !Array.isArray(hidden) || !hidden.every((v) => typeof v === 'string')) {
        throw new Error('Invalid Live Activity registration.');
      }
      if (candidates.has(id)) throw new Error('Live Activity registration already in progress.');
      const entry: Entry = { registration, phoneId, isAuthorized, controller: new AbortController(), expires: Date.now() + ACTIVITY_LIFETIME_MS };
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
      const previous = activities.get(id);
      try {
        // An older refresh must finish before the new selection is sent.
        await wait(previous?.sending?.catch(() => undefined));
        registerSignal.throwIfAborted();
        const snapshot = await wait(mobileQuotaSnapshot());
        attempted = true;
        const content = await wait(deliver(entry, snapshot, registerSignal));
        checkAuthorization(entry);
        registerSignal.throwIfAborted();
        activities.set(id, entry);
        previous?.controller.abort();
        logLiveActivity('registered', id);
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
      }
    },
    revoke(phoneId: string | null) {
      for (const entries of [activities, candidates]) {
        for (const [key, entry] of entries) {
          if (entry.phoneId === phoneId) remove(entries, key, entry, 'revoked');
        }
      }
    },
    close() { usage.off('snapshot', refresh); shutdown.abort(); activities.clear(); candidates.clear(); minSendAtByToken.clear(); },
  };
}
