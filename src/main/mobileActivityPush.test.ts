import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { QuotaActivityContent } from '@shared/mobileQuotaActivity';
import { mobileActivityPush } from './mobileActivityPush';
import { mobileQuotaSnapshot } from './mobileData';
import type { StoredLiveActivity } from './settingsStore';
import { startMobileServer } from './mobileServer';
import { usage } from './usagePoller';

vi.mock('./mobileData', () => ({ mobileQuotaSnapshot: vi.fn() }));
const stored = vi.hoisted(() => ({ secrets: {} as { mobileAccess?: string; mobilePhones?: { id: string }[]; mobileActivities?: StoredLiveActivity[] } }));
vi.mock('./settingsStore', () => ({
  getSettings: () => ({ mobile: {} }),
  getSecrets: () => stored.secrets,
  setMobileActivities: async (mobileActivities: StoredLiveActivity[]) => { stored.secrets = { ...stored.secrets, mobileActivities }; },
}));
vi.mock('./liveActivityLog', () => ({ logLiveActivity: () => undefined }));
vi.mock('./usagePoller', async () => {
  const { EventEmitter } = await import('node:events');
  return { usage: new EventEmitter() };
});

const relay = vi.fn<typeof fetch>();
const request = globalThis.fetch;
const takeSnapshot = vi.mocked(mobileQuotaSnapshot);
const registration = { id: 'activity-id', token: 'ab', hidden: [] };
const phone = 'phone-id';
const authorized = () => true;
const start = new Date('2026-12-01T12:00:00Z');
const lookupInterval = 15 * 60 * 1000;
const registrationTimeoutMs = 10_000;
const activityLifetimeMs = 8 * 60 * 60 * 1000;
const snapshot = (time: number, remaining = 80) => ({
  quotaAt: new Date(Number(start) + time).toISOString(),
  providerQuotaPools: [{ provider: 'claude', columns: [{ label: '5-hour', pool: { remaining, accounts: 1 } }] }],
});
const contentAt = (call: number): QuotaActivityContent => JSON.parse(String(relay.mock.calls[call]?.[1]?.body)).content;
let sender: ReturnType<typeof mobileActivityPush>;

async function refresh() {
  usage.emit('snapshot');
  await setImmediate();
}

async function expectPreviousRefresh(callCount: number) {
  takeSnapshot.mockResolvedValue(snapshot(2, 40));
  await refresh();
  expect(relay).toHaveBeenCalledTimes(callCount);
  expect(JSON.parse(String(relay.mock.lastCall?.[1]?.body))).toMatchObject({ token: registration.token });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  vi.stubGlobal('fetch', relay);
  relay.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  takeSnapshot.mockReset().mockResolvedValue(snapshot(0));
  stored.secrets = { mobileAccess: 'epoch', mobilePhones: [{ id: phone }] };
  sender = mobileActivityPush();
});

afterEach(() => {
  sender.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('refreshes an updated timestamp with unchanged bars at most once per quota lookup interval', async () => {
  await sender.register(registration, phone, authorized);
  takeSnapshot.mockResolvedValue(snapshot(lookupInterval - 1));
  vi.setSystemTime(Number(start) + lookupInterval - 1);
  await refresh();
  expect(relay).toHaveBeenCalledTimes(1);

  takeSnapshot.mockResolvedValue(snapshot(lookupInterval));
  vi.setSystemTime(Number(start) + lookupInterval);
  await refresh();
  expect(relay).toHaveBeenCalledTimes(2);
  expect(contentAt(1).providers).toEqual(contentAt(0).providers);
  expect(contentAt(1).quotaTime).toBe((Number(start) + lookupInterval) / 1000);

  vi.setSystemTime(Number(start) + 2 * lookupInterval);
  await refresh();
  expect(relay).toHaveBeenCalledTimes(2);
});

it('keeps sending to the old registration until a replacement succeeds', async () => {
  const content = await sender.register(registration, phone, authorized);
  expect(content).toEqual(contentAt(0));
  expect(contentAt(0).providers[0]?.provider).toBe('claude');
  const previous = relay.mock.calls[0]?.[1]?.signal;
  const replacement = { ...registration, token: 'cd' };
  relay.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(sender.register(replacement, phone, authorized)).rejects.toThrow('delivery failed');
  expect(previous?.aborted).toBe(false);

  takeSnapshot.mockResolvedValue(snapshot(1, 60));
  await refresh();
  expect(relay).toHaveBeenCalledTimes(3);
  expect(JSON.parse(String(relay.mock.calls[2]?.[1]?.body))).toMatchObject({ token: registration.token });
  expect(contentAt(2).providers[0]?.readings[0]?.remaining).toBe(60);

  await sender.register(replacement, phone, authorized);
  expect(previous?.aborted).toBe(true);
  takeSnapshot.mockResolvedValue(snapshot(2, 40));
  await refresh();
  expect(relay).toHaveBeenCalledTimes(5);
  expect(JSON.parse(String(relay.mock.calls[4]?.[1]?.body))).toMatchObject({ token: replacement.token });
});

it('cancels a replacement waiting for a previous send without aborting that send', async () => {
  await sender.register(registration, phone, authorized);
  const delivery = deferred<Response>();
  relay.mockReturnValueOnce(delivery.promise);
  takeSnapshot.mockResolvedValue(snapshot(1, 60));
  await refresh();
  expect(relay).toHaveBeenCalledTimes(2);
  const previousSignal = relay.mock.lastCall?.[1]?.signal;

  const disconnect = new AbortController();
  const replacement = sender.register({ ...registration, token: 'cd' }, phone, authorized, disconnect.signal);
  disconnect.abort();
  await expect(replacement).rejects.toMatchObject({ name: 'AbortError' });
  expect(previousSignal?.aborted).toBe(false);
  expect(relay).toHaveBeenCalledTimes(2);

  delivery.resolve(new Response(null, { status: 204 }));
  await expectPreviousRefresh(3);
});

it('cancels the replacement relay fetch when the phone disconnects', async () => {
  await sender.register(registration, phone, authorized);
  const server = await startMobileServer(0, {
    authorize: () => phone,
    confirm: async () => false,
  }, () => Promise.reject(new Error('Unexpected overview request.')), undefined, sender.register);
  try {
    const delivery = deferred<Response>();
    relay.mockReturnValueOnce(delivery.promise);
    const disconnect = new AbortController();
    const post = request(`${server.url}/v1/live-activity`, {
      method: 'POST', body: JSON.stringify({ ...registration, token: 'cd' }), signal: disconnect.signal,
    });
    await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(2));
    const relaySignal = relay.mock.lastCall?.[1]?.signal;
    disconnect.abort();
    await expect(post).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(relaySignal?.aborted).toBe(true));

    delivery.resolve(new Response(null, { status: 204 }));
    await expectPreviousRefresh(3);
  } finally {
    await server.close();
  }
});

it('re-pushes the retained selection on a strictly newer second after an uncertain same-second replacement', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(start);
  const sendSeconds: number[] = [];
  relay.mockImplementation(async () => {
    sendSeconds.push(Math.floor(Date.now() / 1000));
    return new Response(null, { status: 204 });
  });
  await sender.register(registration, phone, authorized);
  relay.mockImplementationOnce(async () => {
    sendSeconds.push(Math.floor(Date.now() / 1000));
    throw new Error('network reset after relay write');
  });
  await expect(sender.register({ ...registration, hidden: ['["claude","5-hour"]'] }, phone, authorized)).rejects.toThrow();
  await refresh();
  expect(relay).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1_500);
  await setImmediate();
  expect(relay).toHaveBeenCalledTimes(3);
  expect(contentAt(2)).toEqual(contentAt(0));
  expect(sendSeconds[2]).toBeGreaterThan(sendSeconds[1]!);
});

it('spaces an immediate same-token re-registration onto a strictly newer second after an uncertain edit', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(start);
  const sendSeconds: number[] = [];
  relay.mockImplementation(async () => {
    sendSeconds.push(Math.floor(Date.now() / 1000));
    return new Response(null, { status: 204 });
  });
  await sender.register(registration, phone, authorized);
  relay.mockImplementationOnce(async () => {
    sendSeconds.push(Math.floor(Date.now() / 1000));
    throw new Error('network reset after relay write');
  });
  await expect(sender.register({ ...registration, hidden: ['["claude","5-hour"]'] }, phone, authorized)).rejects.toThrow();
  const recovery = sender.register(registration, phone, authorized);
  await setImmediate();
  expect(relay).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1_500);
  await recovery;
  expect(relay).toHaveBeenCalledTimes(3);
  expect(contentAt(2)).toEqual(contentAt(0));
  expect(sendSeconds[2]).toBeGreaterThan(sendSeconds[1]!);
});

it('shares one registration deadline across the previous send and snapshot lookup', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  await sender.register(registration, phone, authorized);
  const delivery = deferred<Response>();
  relay.mockReturnValueOnce(delivery.promise);
  takeSnapshot.mockResolvedValue(snapshot(1, 60));
  await refresh();
  expect(relay).toHaveBeenCalledTimes(2);

  const ready = deferred<Awaited<ReturnType<typeof mobileQuotaSnapshot>>>();
  takeSnapshot.mockReturnValueOnce(ready.promise);
  const replacement = sender.register({ ...registration, token: 'cd' }, phone, authorized);
  const rejected = expect(replacement).rejects.toMatchObject({ name: 'TimeoutError' });
  await vi.advanceTimersByTimeAsync(registrationTimeoutMs - 1);
  delivery.resolve(new Response(null, { status: 204 }));
  await setImmediate();
  expect(takeSnapshot).toHaveBeenCalledTimes(3);

  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  ready.resolve(snapshot(1, 60));
  await expectPreviousRefresh(3);
});

it('aborts both an active registration and a pending replacement when the phone is revoked', async () => {
  await sender.register(registration, phone, authorized);
  const accepted = relay.mock.calls[0]?.[1]?.signal;
  const delivery = deferred<Response>();
  relay.mockReturnValueOnce(delivery.promise);
  const replacement = sender.register({ ...registration, token: 'cd' }, phone, authorized);
  await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(2));
  const inFlight = relay.mock.calls[1]?.[1]?.signal;
  sender.revoke(phone);
  expect(accepted?.aborted).toBe(true);
  expect(inFlight?.aborted).toBe(true);
  delivery.resolve(new Response(null, { status: 204 }));
  await expect(replacement).rejects.toThrow();
  await refresh();
  expect(relay).toHaveBeenCalledTimes(2);
});

it('rechecks authorization after loading the snapshot and before sending', async () => {
  let allowed = true;
  const ready = deferred<Awaited<ReturnType<typeof mobileQuotaSnapshot>>>();
  takeSnapshot.mockReturnValueOnce(ready.promise);
  const registrationResult = sender.register(registration, phone, () => allowed);
  await vi.waitFor(() => expect(takeSnapshot).toHaveBeenCalledTimes(1));
  allowed = false;
  ready.resolve(snapshot(0));
  await expect(registrationResult).rejects.toThrow('authorization revoked');
  expect(relay).not.toHaveBeenCalled();
});

it('returns the delivered content over HTTP and responds 401 if authorization changes during delivery', async () => {
  let allowed = true;
  const server = await startMobileServer(0, {
    authorize: () => allowed ? phone : false,
    confirm: async () => false,
  }, () => Promise.reject(new Error('Unexpected overview request.')), undefined, sender.register);
  const post = () => request(`${server.url}/v1/live-activity`, { method: 'POST', body: JSON.stringify(registration) });
  try {
    const accepted = await post();
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ content: contentAt(0) });

    const delivery = deferred<Response>();
    relay.mockReturnValueOnce(delivery.promise);
    const replacement = post();
    await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(2));
    allowed = false;
    delivery.resolve(new Response(null, { status: 204 }));
    expect((await replacement).status).toBe(401);
    expect(relay.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  } finally {
    await server.close();
  }
});

it('resumes pushing to a saved registration after a restart, without the phone registering again', async () => {
  await sender.register(registration, phone, authorized);
  sender.close();
  sender = mobileActivityPush();
  takeSnapshot.mockResolvedValue(snapshot(1, 60));
  await refresh();
  expect(relay).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(relay.mock.lastCall?.[1]?.body))).toMatchObject({ token: registration.token });
  expect(contentAt(1).providers[0]?.readings[0]?.remaining).toBe(60);
});

it('does not restore a saved registration once it expires or its phone is unpaired', async () => {
  await sender.register(registration, phone, authorized);
  sender.close();
  stored.secrets = { ...stored.secrets, mobilePhones: [] };
  sender = mobileActivityPush();
  await refresh();
  expect(relay).toHaveBeenCalledTimes(1);

  stored.secrets = { ...stored.secrets, mobilePhones: [{ id: phone }] };
  await sender.register(registration, phone, authorized);
  sender.close();
  vi.setSystemTime(Number(start) + activityLifetimeMs);
  sender = mobileActivityPush();
  await refresh();
  expect(relay).toHaveBeenCalledTimes(2);
  expect(stored.secrets.mobileActivities).toEqual([]);
  expect(stored.secrets.mobileActivities).toEqual([]);
});

const startToken = 'ef';
const origin = '4F6B2C1E-0D3A-4B8E-9C2F-7A1D5E6B3C90';
const bodyAt = (call: number) => JSON.parse(String(relay.mock.calls[call]?.[1]?.body));

it('starts a new activity with the start token once iOS ends the current one', async () => {
  await sender.register({ ...registration, startToken, origin }, phone, authorized);
  relay.mockResolvedValueOnce(new Response(null, { status: 410 }));
  takeSnapshot.mockResolvedValue(snapshot(1, 60));
  await refresh();
  await refresh();
  expect(bodyAt(2)).toMatchObject({ token: startToken, start: true, origin });
  expect(bodyAt(2).content.providers[0].readings[0].remaining).toBe(60);
  expect(stored.secrets.mobileActivities?.[0]).toMatchObject({ id: registration.id, restart: 'sent' });

  takeSnapshot.mockResolvedValue(snapshot(2, 40));
  await refresh();
  expect(relay).toHaveBeenCalledTimes(3);

  await sender.register({ ...registration, id: 'started-id', token: 'cd', startToken }, phone, authorized);
  expect(stored.secrets.mobileActivities?.map((a) => a.id)).toEqual(['started-id']);
});

it('stops updates and restarts when the phone ends its Live Activity', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  await expect(sender.register({ end: true }, phone, authorized)).resolves.toBeNull();
  expect(stored.secrets.mobileActivities).toEqual([]);
  takeSnapshot.mockResolvedValue(snapshot(1, 60));
  await refresh();
  expect(relay).toHaveBeenCalledTimes(1);
});

it('starts a new activity when the current one reaches its lifetime', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  vi.setSystemTime(Number(start) + activityLifetimeMs);
  await refresh();
  await refresh();
  expect(relay).toHaveBeenCalledTimes(2);
  expect(bodyAt(1)).toMatchObject({ token: startToken, start: true });
});

it('stops restarting when the phone never registers the started activity', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  vi.setSystemTime(Number(start) + activityLifetimeMs);
  await refresh();
  await refresh();
  expect(bodyAt(1)).toMatchObject({ start: true });
  vi.setSystemTime(Number(start) + 2 * activityLifetimeMs);
  await refresh();
  await refresh();
  expect(relay).toHaveBeenCalledTimes(2);
  expect(stored.secrets.mobileActivities).toEqual([]);
});

it('rejects a registration whose origin is not a UUID', async () => {
  await expect(sender.register({ ...registration, startToken, origin: 'desktop' }, phone, authorized)).rejects.toThrow('Invalid');
  expect(relay).not.toHaveBeenCalled();
});

it('keeps the original lifetime when the phone re-registers the same activity', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  vi.setSystemTime(Number(start) + activityLifetimeMs - lookupInterval);
  await sender.register({ ...registration, startToken }, phone, authorized);
  vi.setSystemTime(Number(start) + activityLifetimeMs);
  await refresh();
  await refresh();
  expect(bodyAt(2)).toMatchObject({ token: startToken, start: true });
});

it('aborts a pending registration when the phone ends its Live Activity', async () => {
  const delivery = deferred<Response>();
  relay.mockReturnValueOnce(delivery.promise);
  const pending = sender.register({ ...registration, startToken }, phone, authorized);
  await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(1));
  await sender.register({ end: true }, phone, authorized);
  delivery.resolve(new Response(null, { status: 204 }));
  await expect(pending).rejects.toThrow();
  expect(stored.secrets.mobileActivities ?? []).toEqual([]);
});

it('applies and persists providerOrder across Live Activity updates and restarts', async () => {
  takeSnapshot.mockResolvedValue({
    quotaAt: start.toISOString(),
    providerQuotaPools: [
      { provider: 'claude', columns: [{ label: '5h', pool: { remaining: 80, accounts: 1 } }] },
      { provider: 'codex', columns: [{ label: '5h', pool: { remaining: 60, accounts: 1 } }] },
    ],
  });
  await sender.register({ ...registration, providerOrder: ['codex', 'claude'] }, phone, authorized);
  expect(contentAt(0).providers.map((p) => p.provider)).toEqual(['codex', 'claude']);
  expect(stored.secrets.mobileActivities?.[0]?.providerOrder).toEqual(['codex', 'claude']);

  sender.close();
  sender = mobileActivityPush();
  takeSnapshot.mockResolvedValue({
    quotaAt: new Date(Number(start) + 1000).toISOString(),
    providerQuotaPools: [
      { provider: 'claude', columns: [{ label: '5h', pool: { remaining: 70, accounts: 1 } }] },
      { provider: 'codex', columns: [{ label: '5h', pool: { remaining: 50, accounts: 1 } }] },
    ],
  });
  await refresh();
  expect(contentAt(1).providers.map((p) => p.provider)).toEqual(['codex', 'claude']);
});

it('rejects a registration whose providerOrder is malformed', async () => {
  await expect(sender.register({ ...registration, providerOrder: [123 as unknown as string] }, phone, authorized))
    .rejects.toThrow('Invalid');
  expect(relay).not.toHaveBeenCalled();
});

it('applies and persists style across Live Activity updates and restarts', async () => {
  await sender.register({ ...registration, style: 'bands' }, phone, authorized);
  expect(contentAt(0).style).toBe('bands');
  expect(stored.secrets.mobileActivities?.[0]?.style).toBe('bands');

  sender.close();
  sender = mobileActivityPush();
  takeSnapshot.mockResolvedValue(snapshot(1, 65));
  await refresh();
  expect(contentAt(1).style).toBe('bands');

  await expect(sender.register({ ...registration, style: 'fancy' as 'bars' }, phone, authorized))
    .rejects.toThrow('Invalid');
});
