import { DEFAULT_ACTIVITY_RELAY_URL, normalizeActivityRelayUrl, quotaActivityContent } from '@shared/mobileQuotaActivity';
import { mobileQuotaSnapshot } from './mobileData';
import { getSettings } from './settingsStore';
import { usage } from './usagePoller';

interface Registration { id: string; token: string; hidden: string[]; sandbox?: boolean }
const ACTIVITY_LIFETIME_MS = 8 * 60 * 60 * 1000;
const RELAY_TIMEOUT_MS = 15_000;

function resolveRelayEndpoint(): string {
  const override = process.env.SPILLWAY_ACTIVITY_RELAY_URL?.trim();
  const raw = override || getSettings().mobile.activityRelayUrl || DEFAULT_ACTIVITY_RELAY_URL;
  const endpoint = normalizeActivityRelayUrl(raw);
  if (!endpoint) throw new Error('Live Activity relay URL must be an HTTPS URL.');
  return endpoint;
}

export function mobileActivityPush() {
  const activities = new Map<string, { registration: Registration; phoneId: string | null; expires: number; last: string }>();
  const shutdown = new AbortController();
  let pending = Promise.resolve();
  async function deliver(id: string, entry: NonNullable<ReturnType<typeof activities.get>>, snapshot: Awaited<ReturnType<typeof mobileQuotaSnapshot>>) {
    if (activities.get(id) !== entry) return;
    if (entry.expires <= Date.now()) { activities.delete(id); return; }
    const content = quotaActivityContent(snapshot, entry.registration.hidden);
    const bars = JSON.stringify(content.providers);
    if (entry.last === bars) return;
    const endpoint = resolveRelayEndpoint();
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(RELAY_TIMEOUT_MS)]),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: entry.registration.token, sandbox: entry.registration.sandbox === true, content }),
    });
    if (response.status === 410 && activities.get(id) === entry) activities.delete(id);
    if (!response.ok) throw new Error('Live Activity delivery failed.');
    entry.last = bars;
  }
  function refresh() {
    if (!activities.size) return;
    pending = pending.then(async () => {
      if (!activities.size) return;
      const snapshot = await mobileQuotaSnapshot();
      await Promise.allSettled([...activities].map(([id, entry]) => deliver(id, entry, snapshot)));
    }).catch(() => undefined);
  }
  usage.on('snapshot', refresh);
  return {
    async register(registration: Registration, phoneId: string | null) {
      const { id, token, hidden } = registration;
      if (typeof id !== 'string' || !id.length || id.length > 128 || typeof token !== 'string' ||
        !/^(?:[0-9a-f]{2}){1,512}$/.test(token) || !Array.isArray(hidden) || !hidden.every((v) => typeof v === 'string')) {
        throw new Error('Invalid Live Activity registration.');
      }
      const entry = { registration, phoneId, expires: Date.now() + ACTIVITY_LIFETIME_MS, last: '' };
      activities.set(id, entry);
      try { await deliver(id, entry, await mobileQuotaSnapshot()); }
      catch (error) { if (activities.get(id) === entry) activities.delete(id); throw error; }
    },
    revoke(phoneId: string | null) {
      for (const [id, entry] of activities) {
        if (entry.phoneId === phoneId) activities.delete(id);
      }
    },
    close() { usage.off('snapshot', refresh); activities.clear(); shutdown.abort(); },
  };
}
