import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EarlyResetAlert } from '@shared/earlyResets';
import type { QuotaActivityContent } from '@shared/mobileQuotaActivity';
import { earlyResets } from './earlyResetStore';
import { mobileActivityPush } from './mobileActivityPush';
import { mobileQuotaSnapshot } from './mobileData';
import type { StoredLiveActivity, StoredMobilePushToken } from './settingsStore';
import { startMobileServer } from './mobileServer';
import { usage } from './usagePoller';

vi.mock('./mobileData', () => ({ mobileQuotaSnapshot: vi.fn() }));
const stored = vi.hoisted(() => ({ secrets: {} as { mobileAccess?: string; mobilePhones?: { id: string }[]; mobileActivities?: StoredLiveActivity[]; mobilePushTokens?: StoredMobilePushToken[] } }));
vi.mock('./settingsStore', () => ({
  getSettings: () => ({ mobile: {} }),
  getSecrets: () => stored.secrets,
  setMobileActivities: async (mobileActivities: StoredLiveActivity[]) => { stored.secrets = { ...stored.secrets, mobileActivities }; },
  setMobilePushTokens: async (mobilePushTokens: StoredMobilePushToken[]) => { stored.secrets = { ...stored.secrets, mobilePushTokens }; },
  writeFileAtomic: () => undefined,
}));
vi.mock('./liveActivityLog', () => ({ logLiveActivity: () => undefined }));
vi.mock('electron', () => ({ powerMonitor: { on: vi.fn(), off: vi.fn() } }));
const latestUsage = vi.hoisted(() => ({ value: {} as object | null }));
vi.mock('./usagePoller', async () => {
  const { EventEmitter } = await import('node:events');
  return { usage: Object.assign(new EventEmitter(), { latest: () => latestUsage.value }) };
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
const startRetryMs = 5 * 60 * 1000;
const retireLeadMs = 2 * startRetryMs;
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
  latestUsage.value = {};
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
const updatedStartToken = '0123';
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

it('retries an owed start without waiting for backoff when the phone changes its token', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  await sender.register({ ...registration, startToken }, phone, authorized);
  relay.mockResolvedValueOnce(new Response(null, { status: 410 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  takeSnapshot.mockResolvedValue(snapshot(1, 60));
  await refresh();
  await refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(relay).toHaveBeenCalledTimes(3);
  expect(bodyAt(2)).toMatchObject({ token: startToken, start: true });

  await expect(sender.register({ startToken: updatedStartToken }, phone, authorized)).resolves.toBeNull();
  await vi.advanceTimersByTimeAsync(0);
  expect(relay).toHaveBeenCalledTimes(4);
  expect(bodyAt(3)).toMatchObject({ token: updatedStartToken, start: true });
});

it('waits up to one activity lifetime for a new token after a start returns 410', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  await sender.register({ ...registration, startToken }, phone, authorized);
  relay.mockResolvedValueOnce(new Response(null, { status: 410 }))
    .mockResolvedValueOnce(new Response(null, { status: 410 }))
    .mockResolvedValueOnce(new Response(null, { status: 410 }));
  takeSnapshot.mockResolvedValue(snapshot(1, 60));
  await refresh();
  await refresh();
  expect(bodyAt(2)).toMatchObject({ token: startToken, start: true });

  await sender.register({ startToken: updatedStartToken }, phone, authorized);
  await vi.advanceTimersByTimeAsync(0);
  expect(relay).toHaveBeenCalledTimes(4);
  expect(bodyAt(3)).toMatchObject({ token: updatedStartToken, start: true });
  expect(stored.secrets.mobileActivities?.[0]).toMatchObject({ restart: 'due', startToken: undefined });

  takeSnapshot.mockClear();
  await vi.advanceTimersByTimeAsync(activityLifetimeMs - 1);
  expect(takeSnapshot).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(stored.secrets.mobileActivities).toEqual([]);
  expect(relay).toHaveBeenCalledTimes(4);
});

it('retries with the new token when an in-flight start is rejected with 410', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  await sender.register({ ...registration, startToken }, phone, authorized);
  const starting = deferred<Response>();
  relay.mockResolvedValueOnce(new Response(null, { status: 410 })).mockReturnValueOnce(starting.promise);
  takeSnapshot.mockResolvedValue(snapshot(1, 60));
  await refresh();
  await refresh();
  expect(bodyAt(2)).toMatchObject({ token: startToken, start: true });

  const updated = sender.register({ startToken: updatedStartToken }, phone, authorized);
  starting.resolve(new Response(null, { status: 410 }));
  await updated;
  await setImmediate();
  await vi.advanceTimersByTimeAsync(0);
  expect(relay).toHaveBeenCalledTimes(4);
  expect(bodyAt(3)).toMatchObject({ token: updatedStartToken, start: true });
  expect(stored.secrets.mobileActivities?.[0]).toMatchObject({ restart: 'sent', startToken: updatedStartToken });
});

it('retries with the full registration token when both the old start and the update return 410', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  await sender.register({ ...registration, startToken }, phone, authorized);
  const starting = deferred<Response>();
  relay.mockResolvedValueOnce(new Response(null, { status: 410 })).mockReturnValueOnce(starting.promise)
    .mockResolvedValueOnce(new Response(null, { status: 410 }));
  takeSnapshot.mockResolvedValue(snapshot(1, 60));
  await refresh();
  await refresh();
  expect(bodyAt(2)).toMatchObject({ token: startToken, start: true });

  const updated = sender.register({ ...registration, startToken: updatedStartToken }, phone, authorized);
  starting.resolve(new Response(null, { status: 410 }));
  await expect(updated).rejects.toThrow('delivery failed');
  expect(bodyAt(3)).toMatchObject({ token: registration.token });
  await vi.advanceTimersByTimeAsync(0);
  expect(relay).toHaveBeenCalledTimes(5);
  expect(bodyAt(4)).toMatchObject({ token: updatedStartToken, start: true });
});

it('keeps the start token of a registration refused while the same activity registers', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  const delivering = deferred<Response>();
  relay.mockReturnValueOnce(delivering.promise);
  const first = sender.register({ ...registration, startToken }, phone, authorized);
  await setImmediate();
  await expect(sender.register({ ...registration, startToken: updatedStartToken }, phone, authorized)).rejects.toThrow('already in progress');
  expect(stored.secrets.mobileActivities?.[0]?.startToken).toBe(updatedStartToken);
  delivering.resolve(new Response(null, { status: 204 }));
  await first;
  expect(stored.secrets.mobileActivities?.[0]?.startToken).toBe(updatedStartToken);
});

it('accepts a standalone start token only when it is hex and the phone is authorized', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  await expect(sender.register({ startToken: updatedStartToken }, phone, () => false)).rejects.toThrow('Invalid');
  await expect(sender.register({ startToken: 'not-hex' }, phone, authorized)).rejects.toThrow('Invalid');
  expect(stored.secrets.mobileActivities?.[0]?.startToken).toBe(startToken);
  await expect(sender.register({ startToken: updatedStartToken }, phone, authorized)).resolves.toBeNull();
  expect(stored.secrets.mobileActivities?.[0]?.startToken).toBe(updatedStartToken);
  expect(relay).toHaveBeenCalledTimes(1);
});

it('commits the new start token when it arrives during an activity registration', async () => {
  const delivery = deferred<Response>();
  relay.mockReturnValueOnce(delivery.promise);
  const pending = sender.register({ ...registration, startToken }, phone, authorized);
  await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(1));
  const updated = expect(sender.register({ startToken: updatedStartToken }, phone, authorized)).resolves.toBeNull();
  delivery.resolve(new Response(null, { status: 204 }));
  await Promise.all([pending, updated]);
  expect(stored.secrets.mobileActivities?.[0]?.startToken).toBe(updatedStartToken);
});

it('stops updates and restarts when the phone ends its Live Activity', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  await expect(sender.register({ end: true }, phone, authorized)).resolves.toBeNull();
  expect(stored.secrets.mobileActivities).toEqual([]);
  takeSnapshot.mockResolvedValue(snapshot(1, 60));
  await refresh();
  expect(relay).toHaveBeenCalledTimes(1);
});

it('ends and dismisses the activity before the iOS lifetime limit, then starts its replacement', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  vi.setSystemTime(Number(start) + activityLifetimeMs - retireLeadMs - 1);
  await refresh();
  expect(relay).toHaveBeenCalledTimes(1);

  vi.setSystemTime(Number(start) + activityLifetimeMs - retireLeadMs);
  await refresh();
  expect(relay).toHaveBeenCalledTimes(3);
  expect(bodyAt(1)).toMatchObject({ token: registration.token, end: true });
  expect(bodyAt(1).content.providers[0].readings[0].remaining).toBe(80);
  expect(bodyAt(2)).toMatchObject({ token: startToken, start: true });
  expect(stored.secrets.mobileActivities?.[0]).toMatchObject({ restart: 'sent' });
});

it('waits to start until the end push lands, and starts once iOS already ended the activity', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  vi.setSystemTime(Number(start) + activityLifetimeMs - retireLeadMs);
  relay.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await refresh();
  expect(relay).toHaveBeenCalledTimes(2);
  expect(stored.secrets.mobileActivities?.[0]).toMatchObject({ restart: 'retire' });

  // A restart before the retry keeps the owed end push.
  sender.close();
  sender = mobileActivityPush();
  vi.setSystemTime(Number(start) + activityLifetimeMs - retireLeadMs + startRetryMs);
  relay.mockResolvedValueOnce(new Response(null, { status: 410 }));
  await refresh();
  expect(relay).toHaveBeenCalledTimes(4);
  expect(bodyAt(2)).toMatchObject({ token: registration.token, end: true });
  expect(bodyAt(3)).toMatchObject({ token: startToken, start: true });
});

it('counts the lifetime from the activity start when a push-started activity registers late', async () => {
  const startedAt = (Number(start) - activityLifetimeMs + retireLeadMs) / 1000;
  await sender.register({ ...registration, startToken, startedAt }, phone, authorized);
  await refresh();
  expect(relay).toHaveBeenCalledTimes(3);
  expect(bodyAt(1)).toMatchObject({ end: true });
  expect(bodyAt(2)).toMatchObject({ start: true });
});

it('retires the activity on time without a usage snapshot', async () => {
  sender.close();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(start);
  sender = mobileActivityPush();
  await sender.register({ ...registration, startToken }, phone, authorized);
  await vi.advanceTimersByTimeAsync(activityLifetimeMs - retireLeadMs);
  await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(3));
  expect(bodyAt(1)).toMatchObject({ end: true });
  expect(bodyAt(2)).toMatchObject({ start: true });
});

it('stores a whole-millisecond expiry from a fractional startedAt', async () => {
  await sender.register({ ...registration, startToken, startedAt: Number(start) / 1000 - 0.123456 }, phone, authorized);
  expect(Number.isSafeInteger(stored.secrets.mobileActivities?.[0]?.expires)).toBe(true);
});

it('waits for the first usage snapshot before retiring a restored activity', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  sender.close();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(Number(start) + activityLifetimeMs - retireLeadMs);
  latestUsage.value = null;
  sender = mobileActivityPush();
  await vi.advanceTimersByTimeAsync(retireLeadMs / 2);
  expect(relay).toHaveBeenCalledTimes(1);

  latestUsage.value = {};
  await refresh();
  await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(3));
  expect(bodyAt(1)).toMatchObject({ end: true });
});

it('never extends the expiry when the same activity re-registers with a later startedAt', async () => {
  await sender.register({ ...registration, startToken, startedAt: Number(start) / 1000 }, phone, authorized);
  vi.setSystemTime(Number(start) + lookupInterval);
  await sender.register({ ...registration, startToken, startedAt: (Number(start) + lookupInterval) / 1000 }, phone, authorized);
  expect(stored.secrets.mobileActivities?.[0]?.expires).toBe(Number(start) + activityLifetimeMs);
});

it('retries a retirement after a failed quota read instead of waiting for the next poll', async () => {
  sender.close();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(start);
  sender = mobileActivityPush();
  await sender.register({ ...registration, startToken }, phone, authorized);
  takeSnapshot.mockRejectedValueOnce(new Error('read failed'));
  await vi.advanceTimersByTimeAsync(activityLifetimeMs - retireLeadMs);
  expect(relay).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(startRetryMs);
  await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(3));
  expect(bodyAt(1)).toMatchObject({ end: true });
});

it('retries a restored retirement after a failed quota read', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  vi.setSystemTime(Number(start) + activityLifetimeMs - retireLeadMs);
  relay.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await refresh();
  sender.close();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  takeSnapshot.mockRejectedValueOnce(new Error('read failed'));
  sender = mobileActivityPush();
  await vi.advanceTimersByTimeAsync(0);
  expect(relay).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(startRetryMs);
  await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(4));
  expect(bodyAt(2)).toMatchObject({ end: true });
  expect(bodyAt(3)).toMatchObject({ start: true });
});

it('keeps an owed retirement and its expiry when the same activity re-registers', async () => {
  const startedAt = Number(start) / 1000;
  await sender.register({ ...registration, startToken, startedAt }, phone, authorized);
  vi.setSystemTime(Number(start) + activityLifetimeMs - retireLeadMs);
  relay.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await refresh();
  await sender.register({ ...registration, startToken, startedAt: startedAt + retireLeadMs / 1000 }, phone, authorized);
  expect(stored.secrets.mobileActivities?.[0]).toMatchObject({ restart: 'retire', expires: Number(start) + activityLifetimeMs });
});

it('lets an end push in flight finish before the same activity re-registers', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  vi.setSystemTime(Number(start) + activityLifetimeMs - retireLeadMs);
  const ending = deferred<Response>();
  relay.mockReturnValueOnce(ending.promise);
  usage.emit('snapshot');
  await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(2));
  const reregistered = sender.register({ ...registration, startToken }, phone, authorized);
  ending.resolve(new Response(null, { status: 204 }));
  await reregistered;
  expect(bodyAt(1)).toMatchObject({ end: true });
  expect(bodyAt(2)).toMatchObject({ token: startToken, start: true });
  expect(stored.secrets.mobileActivities?.[0]).toMatchObject({ restart: 'sent' });
  await refresh();
  expect(relay).toHaveBeenCalledTimes(4);
});

it('rejects a malformed startedAt, a non-UUID origin or a malformed providerOrder without relaying', async () => {
  for (const startedAt of [0, -1, Number.NaN, '1']) {
    await expect(sender.register({ ...registration, startedAt } as never, phone, authorized)).rejects.toThrow('Invalid');
  }
  await expect(sender.register({ ...registration, startToken, origin: 'desktop' }, phone, authorized)).rejects.toThrow('Invalid');
  await expect(sender.register({ ...registration, providerOrder: [123 as unknown as string] }, phone, authorized))
    .rejects.toThrow('Invalid');
  expect(relay).not.toHaveBeenCalled();
});

it('stops restarting when the phone never registers the started activity', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  vi.setSystemTime(Number(start) + activityLifetimeMs);
  await refresh();
  expect(bodyAt(2)).toMatchObject({ start: true });
  vi.setSystemTime(Number(start) + 2 * activityLifetimeMs);
  await refresh();
  await refresh();
  expect(relay).toHaveBeenCalledTimes(3);
  expect(stored.secrets.mobileActivities).toEqual([]);
});

it('keeps the original lifetime when the phone re-registers the same activity', async () => {
  await sender.register({ ...registration, startToken }, phone, authorized);
  vi.setSystemTime(Number(start) + activityLifetimeMs - lookupInterval);
  await sender.register({ ...registration, startToken }, phone, authorized);
  vi.setSystemTime(Number(start) + activityLifetimeMs - retireLeadMs - 1);
  await refresh();
  expect(relay).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Number(start) + activityLifetimeMs - retireLeadMs);
  await refresh();
  expect(bodyAt(2)).toMatchObject({ end: true });
  expect(bodyAt(3)).toMatchObject({ token: startToken, start: true });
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

it('pushes early-reset alert on Live Activity and clears it immediately when dismissed', async () => {
  const earlyReset: EarlyResetAlert = {
    title: 'Claude reset early',
    body: 'Weekly reset 2d early',
    detectedAt: Number(start) / 1000,
    items: [{ provider: 'claude', accountKey: 'acct-1', windowKey: 'seven_day', resetAt: Number(start) + 7 * 86_400_000 }],
  };
  await sender.register(registration, phone, authorized);
  expect(contentAt(0).earlyReset).toBeUndefined();

  takeSnapshot.mockResolvedValue({ ...snapshot(1, 100), earlyReset });
  await refresh();
  const alertCall = JSON.parse(String(relay.mock.calls[1]?.[1]?.body));
  expect(alertCall.content.earlyReset).toEqual(earlyReset);
  expect(alertCall.alert).toEqual({ title: earlyReset.title, body: earlyReset.body });

  takeSnapshot.mockResolvedValue(snapshot(2, 100));
  earlyResets.dismiss(earlyReset.items, [], { propagate: false });
  await setImmediate();
  await setImmediate();
  const clearCall = JSON.parse(String(relay.mock.calls[2]?.[1]?.body));
  expect(clearCall.content.earlyReset).toBeUndefined();
  expect(clearCall.alert).toBeUndefined();
});

it('sends standard APNs push via /v1/push once per early reset when no Live Activity is active', async () => {
  const earlyReset: EarlyResetAlert = {
    title: 'Codex reset early',
    body: '5-hour reset 1h early',
    detectedAt: Number(start) / 1000,
    items: [{ provider: 'codex', accountKey: 'acct-2', windowKey: 'five_hour', resetAt: Number(start) + 5 * 3_600_000 }],
  };
  sender.registerPushToken({ token: 'deadbeef', sandbox: true }, phone, authorized);
  takeSnapshot.mockResolvedValue({ ...snapshot(1, 100), earlyReset });

  await refresh();
  expect(relay).toHaveBeenCalledTimes(1);
  expect(String(relay.mock.calls[0]?.[0])).toMatch(/\/v1\/push$/);
  const pushBody = JSON.parse(String(relay.mock.calls[0]?.[1]?.body));
  expect(pushBody).toMatchObject({ token: 'deadbeef', sandbox: true, title: earlyReset.title, body: earlyReset.body, category: 'EARLY_RESET' });

  // Repeat poll with the same early reset does not spam duplicate push notifications.
  await refresh();
  expect(relay).toHaveBeenCalledTimes(1);
});

it('delivers BOTH Live Activity alert and /v1/push when a phone has both registered', async () => {
  const earlyReset: EarlyResetAlert = {
    title: 'Antigravity reset early',
    body: 'Gemini · Weekly reset 5d 1h early',
    detectedAt: Number(start) / 1000,
    items: [{
      provider: 'antigravity', accountKey: 'acct-ag', windowKey: 'ag_summary:gemini-weekly',
      resetAt: Number(start) + 5 * 86_400_000, detectedAt: Number(start), inPlace: true,
    }],
  };
  await sender.register(registration, phone, authorized);
  sender.registerPushToken({ token: 'cafebabe', sandbox: true }, phone, authorized);
  await setImmediate();
  relay.mockClear();

  takeSnapshot.mockResolvedValue({ ...snapshot(1, 100), earlyReset });
  await refresh();
  const calls = relay.mock.calls.map(([url, init]) => ({ url: String(url), body: JSON.parse(String(init?.body)) }));
  const activityCall = calls.find((c) => c.url.endsWith('/v1/activity'));
  const pushCall = calls.find((c) => c.url.endsWith('/v1/push'));
  expect(pushCall).toBeDefined();
  expect(activityCall).toBeDefined();
  expect(activityCall?.body.alert).toMatchObject({ title: earlyReset.title, body: earlyReset.body, sound: false });
  expect(pushCall?.body.collapseId).toMatch(/^er-antigravity-/);

  // Recreating the push manager (simulated desktop restart) preserves notified keys:
  // /v1/push is NOT re-sent, and /v1/activity updates content.earlyReset silently (no alert re-buzz).
  sender.close();
  relay.mockClear();
  sender = mobileActivityPush();
  await refresh();
  const afterRestart = relay.mock.calls.map(([url, init]) => ({ url: String(url), body: JSON.parse(String(init?.body)) }));
  expect(afterRestart.some((c) => c.url.endsWith('/v1/push'))).toBe(false);
  const restartedActivity = afterRestart.find((c) => c.url.endsWith('/v1/activity'));
  expect(restartedActivity?.body.content.earlyReset).toEqual(earlyReset);
  expect(restartedActivity?.body.alert).toBeUndefined();
});

it.each([410, 204])('ignores a stale push response (%i) after the phone replaces its token', async (status) => {
  const pending = deferred<Response>();
  relay.mockReturnValueOnce(pending.promise);
  const earlyReset = {
    title: 'Reset', body: 'Weekly reset', detectedAt: Number(start) / 1000,
    items: [{ provider: 'claude', accountKey: 'acct', windowKey: 'seven_day', resetAt: Number(start) + activityLifetimeMs }],
  };
  takeSnapshot.mockResolvedValue({ ...snapshot(1), earlyReset });
  sender.registerPushToken({ token: 'aa', sandbox: true }, phone, authorized);
  await setImmediate();
  expect(relay).toHaveBeenCalledOnce();
  sender.registerPushToken({ token: 'bb', sandbox: true }, phone, authorized);
  pending.resolve(new Response(null, { status }));
  await setImmediate();
  await refresh();
  expect(stored.secrets.mobilePushTokens?.[0]?.token).toBe('bb');
  expect(relay.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).token)).toEqual(['aa', 'bb']);
});
