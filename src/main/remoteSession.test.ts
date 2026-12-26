import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EVENTS } from '@shared/ipcChannels';
import { UNENCRYPTED_ERROR } from '@shared/remoteInstances';
import type { Handlers } from './ipcHandlers';
import { readPin } from './pinnedFetch';
import { REMOTE_EVENTS_RETRY_MS, type RemoteFetch } from './remoteClient';
import { createRemoteSession, STALE_PAGE_ERROR, type RemoteSession } from './remoteSession';
import type { StoredRemoteInstance } from './settingsStore';
import type { StoredWebLink } from './webLinks';
import { createWebServer, type WebServer } from './webServer';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A real Spillway web server whose handlers name the instance answering. */
async function startInstance(name: string, token: string, { keepsLinks = true } = {}) {
  const staticDir = mkdtempSync(path.join(os.tmpdir(), 'spillway-remote-'));
  const calls: { method: string; args: unknown[] }[] = [];
  const handlers = new Proxy({}, {
    get: (_t, method: string) => (...args: unknown[]) => { calls.push({ method, args }); return { instance: name, method }; },
  }) as unknown as Handlers;
  const access = { token, links: [] as StoredWebLink[] };
  const server = createWebServer({
    host: '127.0.0.1', port: 0, staticDir, handlers, getAccessToken: () => access.token,
    links: keepsLinks ? { list: () => access.links, save: async (link) => { access.links = [...access.links.filter((l) => l.id !== link.id), link]; } } : undefined,
  });
  const { port } = await server.start();
  cleanups.push(async () => { await server.close(); rmSync(staticDir, { recursive: true, force: true }); });
  return { server, calls, access, stored: { id: name, label: name, url: `http://127.0.0.1:${port}`, token } satisfies StoredRemoteInstance };
}

function startSession(list: StoredRemoteInstance[], remoteFetch: RemoteFetch = fetch) {
  const emitted: { channel: string; payload: unknown }[] = [];
  const reload = vi.fn();
  const store = { list: () => list, save: vi.fn(async (next: StoredRemoteInstance[]) => { list = next; }) };
  const open = () => {
    const session = createRemoteSession({ store, machineName: () => 'desk', instanceId: () => 'id-desk', fetch: remoteFetch, readPin, emit: (channel, payload) => emitted.push({ channel, payload }), reload });
    cleanups.push(() => session.dispose());
    return session;
  };
  return { session: open(), open, emitted, reload, store };
}

/** The session's own: its state, and catching up after a reconnect. */
const OWN_EVENTS: ReadonlySet<string> = new Set([EVENTS.onRemoteInstances, EVENTS.onResync, EVENTS.onActivityReset]);
const instanceEvents = (emitted: { channel: string; payload: unknown }[]) => emitted.filter((e) => !OWN_EVENTS.has(e.channel));
const connection = (session: RemoteSession, id: string) => session.state().instances.find((i) => i.id === id)?.connection;
const waitLinked = (store: { list(): StoredRemoteInstance[] }, id: string) =>
  vi.waitFor(() => expect(store.list().find((r) => r.id === id)?.linked).toBe(true));
const waitOnline = (session: RemoteSession, id: string) => vi.waitFor(() => expect(connection(session, id)).toBe('online'));

it('asks to link an unencrypted instance again, and sends it nothing', async () => {
  const send = vi.fn<RemoteFetch>();
  const { session, store } = startSession([{ id: 'old', label: 'Old', url: 'http://192.168.1.5:47331', token: 'secret', linked: true, instance: 'id-old' }], send);
  session.start();
  await vi.waitFor(() => expect(session.state().instances[0]).toMatchObject({ connection: 'offline', error: UNENCRYPTED_ERROR }));
  session.select('old');
  await expect(session.route('proxyStatus', [], session.generation())).rejects.toThrow(UNENCRYPTED_ERROR);
  await expect(session.accept({ code: 'code', instance: null, urls: ['http://192.168.1.5:47331'] })).rejects.toThrow(UNENCRYPTED_ERROR);
  await expect(session.save({ id: null, label: 'New', url: 'http://192.168.1.5:47331', token: 't' }, null)).rejects.toThrow(UNENCRYPTED_ERROR);
  expect(send).not.toHaveBeenCalled();
  expect(store.save).not.toHaveBeenCalled();
});

describe('remote session against real web servers', () => {
  it('round-trips RPCs and live events to the shown instance', async () => {
    const a = await startInstance('a', 'token-a');
    const { session, emitted, reload } = startSession([a.stored]);
    session.select('a');
    expect(reload).toHaveBeenCalledOnce();
    const page = session.generation();

    await expect(session.route('proxyStatus', [], page)).resolves.toEqual({ instance: 'a', method: 'proxyStatus' });
    await session.route('usageRefresh', ['cred', undefined], page);
    await session.route('usageRefresh', [undefined], page);
    expect(a.calls.slice(-2).map((c) => c.args)).toEqual([['cred'], []]);

    await waitOnline(session, 'a');
    a.server.broadcast(EVENTS.onMaximized, true);
    a.server.broadcast(EVENTS.onProxyStatus, { state: 'running' });
    await vi.waitFor(() => expect(instanceEvents(emitted)).toEqual([{ channel: EVENTS.onProxyStatus, payload: { state: 'running' } }]));
  });

  it('tells the page to catch up each time the event stream reopens, but not when it first opens', async () => {
    const a = await startInstance('a', 'token-a', { keepsLinks: false });
    const { session, emitted } = startSession([a.stored]);
    const resyncs = () => {
      const count = (channel: string) => emitted.filter((e) => e.channel === channel).length;
      expect(count(EVENTS.onActivityReset)).toBe(count(EVENTS.onResync));
      return count(EVENTS.onResync);
    };
    session.select('a');
    await waitOnline(session, 'a');
    expect(resyncs()).toBe(0);

    a.server.revokeTokenAccess();
    await vi.waitFor(() => expect(connection(session, 'a')).toBe('offline'));
    expect(resyncs()).toBe(0);
    await vi.waitFor(() => expect(resyncs()).toBe(1), { timeout: 2 * REMOTE_EVENTS_RETRY_MS });

    session.select('a');
    await waitOnline(session, 'a');
    expect(resyncs()).toBe(1);
  });

  it('switches without letting the previous instance reach the new page', async () => {
    const a = await startInstance('a', 'token-a');
    const b = await startInstance('b', 'token-b');
    const { session, emitted, reload } = startSession([a.stored, b.stored]);

    expect(session.passesLocalEvent(EVENTS.onProxyStatus)).toBe(true);
    const localPage = session.generation();
    session.select('a');
    await waitOnline(session, 'a');
    // Local events stop reaching the window; its own window events still do.
    expect(session.passesLocalEvent(EVENTS.onProxyStatus)).toBe(false);
    expect(session.passesLocalEvent(EVENTS.onMaximized)).toBe(true);
    await expect(session.route('setSettings', [{ from: 'local page' }], localPage)).rejects.toThrow(STALE_PAGE_ERROR);
    expect(a.calls).toEqual([]);

    const pageA = session.generation();
    session.select('b');
    await waitOnline(session, 'b');
    emitted.length = 0;
    a.server.broadcast(EVENTS.onSnapshot, 'from a');
    b.server.broadcast(EVENTS.onSnapshot, 'from b');
    await vi.waitFor(() => expect(instanceEvents(emitted).map((e) => e.payload)).toEqual(['from b']));
    await expect(session.route('proxyStart', [], pageA)).rejects.toThrow(STALE_PAGE_ERROR);
    await expect(session.route('proxyStart', [], session.generation())).resolves.toEqual({ instance: 'b', method: 'proxyStart' });
    expect(a.calls.map((c) => c.method)).not.toContain('proxyStart');

    session.select(null);
    expect(reload).toHaveBeenCalledTimes(3);
    expect(session.route('proxyStart', [], session.generation())).toBeUndefined();
    expect(session.passesLocalEvent(EVENTS.onProxyStatus)).toBe(true);
    emitted.length = 0;
    b.server.broadcast(EVENTS.onSnapshot, 'late b');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(instanceEvents(emitted)).toEqual([]);
  });

  it('keeps clipboard, browser and instance calls local, and freezes the tray while a remote is shown', async () => {
    const a = await startInstance('a', 'token-a');
    const { session } = startSession([a.stored]);
    const localPage = session.generation();
    session.select('a');
    const page = session.generation();
    expect(session.route('copyText', ['x'], page)).toBeUndefined();
    expect(session.route('remoteInstances', [], page)).toBeUndefined();
    await expect(session.route('setLimitTrays', [[]], page)).resolves.toBeUndefined();
    // A page from before the switch reaches nothing, local tray included.
    await expect(session.route('setAppTooltip', ['old'], localPage)).rejects.toThrow(STALE_PAGE_ERROR);
    expect(a.calls).toEqual([]);
  });

  it('reports a rejected token without forwarding anything', async () => {
    const a = await startInstance('a', 'token-a');
    const { session, emitted } = startSession([{ ...a.stored, token: 'wrong' }]);
    await expect(session.test({ id: 'a', label: 'a', url: a.stored.url, token: '' })).resolves.toMatchObject({ connection: 'unauthorized' });
    session.select('a');
    await vi.waitFor(() => expect(connection(session, 'a')).toBe('unauthorized'));
    await expect(session.route('proxyStatus', [], session.generation())).rejects.toThrow('rejected the access token');
    expect(instanceEvents(emitted)).toEqual([]);
  });
});

describe('lasting links', () => {
  it('replaces the access token with its own credential, which survives rotation', async () => {
    const a = await startInstance('a', 'token-a');
    const remoteFetch = vi.fn<RemoteFetch>(fetch);
    const { session, store, emitted, reload } = startSession([a.stored], remoteFetch);
    session.select('a');
    const page = session.generation();
    await waitLinked(store, 'a');
    expect(store.list()[0]!.token).not.toBe('token-a');
    expect(a.access.links).toMatchObject([{ id: 'a', name: 'desk' }]);
    expect(JSON.stringify(a.access.links)).not.toContain(store.list()[0]!.token);
    await vi.waitFor(() => expect(remoteFetch).toHaveBeenCalledWith(`${a.stored.url}/api/events`, expect.objectContaining({
      headers: { authorization: `Bearer ${store.list()[0]!.token}` },
    }), undefined));
    await waitOnline(session, 'a');
    expect(session.generation()).toBe(page);
    expect(reload).toHaveBeenCalledOnce();

    a.access.token = 'rotated';
    a.server.revokeTokenAccess();
    await expect(session.route('proxyStatus', [], session.generation())).resolves.toMatchObject({ instance: 'a' });
    a.server.broadcast(EVENTS.onProxyStatus, 'after rotation');
    await vi.waitFor(() => expect(instanceEvents(emitted).map((e) => e.payload)).toContain('after rotation'));
    a.access.links = [];
    a.server.disconnectLink('a');
    await vi.waitFor(() => expect(connection(session, 'a')).toBe('offline'));
  });

  it.each(['probe', 'stream'])('recovers a lost registration reply after restart via %s', async (trigger) => {
    const a = await startInstance('a', 'token-a');
    let sent: string | undefined;
    let savedBeforePost: unknown;
    const { session, open, store } = startSession([a.stored], async (url, init) => {
      if (!url.endsWith('/api/auth/link') || sent) return fetch(url, init);
      sent = (JSON.parse(String(init?.body)) as { token: string }).token;
      savedBeforePost = store.list()[0];
      await (await fetch(url, init)).text();
      throw new Error('Reply lost');
    });
    session.select('a');
    await expect(session.route('rotateWebToken', [], session.generation())).rejects.toThrow('Not rotated');
    expect(a.access.links).toHaveLength(1);
    expect(savedBeforePost).toMatchObject({ token: 'token-a', pending: sent });
    session.dispose();
    a.access.token = 'rotated';
    a.server.revokeTokenAccess();
    const restarted = open();
    if (trigger === 'probe') restarted.start();
    else restarted.select('a');
    await waitLinked(store, 'a');
    expect(store.list()[0]).toEqual({ ...a.stored, token: sent, linked: true });
    await waitOnline(restarted, 'a');
  });

  it('keeps retrying the shown instance until it is linked', async () => {
    const a = await startInstance('a', 'token-a');
    let lost = 0;
    let losing = true;
    const { session, open, store } = startSession([a.stored], async (url, init) => {
      const res = await fetch(url, init);
      if (!losing || !url.endsWith('/api/auth/link') || !res.ok) return res;
      await res.text();
      lost++;
      throw new Error('Reply lost');
    });
    session.select('a');
    await vi.waitFor(() => expect(lost).toBe(1));
    session.dispose();
    a.access.token = 'rotated';
    const restarted = open();
    restarted.select('a');
    await vi.waitFor(() => expect(lost).toBe(2));
    expect(connection(restarted, 'a')).toBe('unauthorized');
    losing = false;
    restarted.start();
    await waitLinked(store, 'a');
    await waitOnline(restarted, 'a');
  });

  it('rejects a successful HTTP response containing an HTML fallback', async () => {
    const a = await startInstance('a', 'token-a');
    const { session, store } = startSession([a.stored], (url, init) => url.endsWith('/api/auth/link')
      ? Promise.resolve(new Response('<html>Fallback</html>')) : fetch(url, init));
    session.select('a');
    await expect(session.route('rotateWebToken', [], session.generation())).rejects.toThrow('Not rotated');
    expect(store.list()[0]!.linked).toBeUndefined();
  });

  it('gets its own credential before rotating the token through the link', async () => {
    const a = await startInstance('a', 'token-a');
    const { session, store } = startSession([a.stored]);
    session.select('a');
    await session.route('rotateWebToken', [], session.generation());
    expect(store.list()[0]!.linked).toBe(true);
    expect(a.calls.at(-1)!.method).toBe('rotateWebToken');
  });

  it('refuses to rotate while the link depends on the token, and keeps it working', async () => {
    const old = await startInstance('old', 'token-old', { keepsLinks: false });
    const { session, store } = startSession([old.stored]);
    session.select('old');
    await expect(session.route('rotateWebToken', [], session.generation())).rejects.toThrow('Not rotated');
    expect(old.calls).toEqual([]);
    expect(store.list()).toEqual([{ ...old.stored, pending: expect.any(String) }]);
    await expect(session.route('proxyStatus', [], session.generation())).resolves.toMatchObject({ instance: 'old' });
  });

  it('links several instances at once without losing any', async () => {
    const a = await startInstance('a', 'token-a');
    const b = await startInstance('b', 'token-b');
    const { session, store } = startSession([a.stored, b.stored]);
    session.start();
    await waitLinked(store, 'a');
    await waitLinked(store, 'b');
    expect(store.list().map((r) => r.id)).toEqual(['a', 'b']);
  });
});

describe('linking instances', () => {
  it('validates drafts, keeps a saved token on edit, and never exposes tokens', async () => {
    const a = await startInstance('a', 'token-a');
    const { session, store } = startSession([]);
    await expect(session.save({ id: null, label: 'a', url: 'ftp://host', token: 't' }, null)).rejects.toThrow('http');
    await expect(session.save({ id: null, label: 'a', url: a.stored.url, token: ' ' }, null)).rejects.toThrow('access token');
    const { id, outcome } = await session.save({ id: null, label: ' Debian ', url: `${a.stored.url}/`, token: 'token-a' }, null);
    expect(outcome).toBe('linked');
    expect(store.list()[0]!.linked).toBe(true);
    expect(session.state().instances[0]).toMatchObject({ id, linked: true });
    expect(store.save.mock.calls[0]![0]).toEqual([{ id, label: 'Debian', url: a.stored.url, token: 'token-a' }]);
    await waitLinked(store, id);
    const credential = store.list()[0]!.token;
    await session.save({ id, label: 'Renamed', url: a.stored.url, token: '' }, null);
    expect(store.list()[0]).toEqual({ id, label: 'Renamed', url: a.stored.url, token: credential, linked: true });
    expect(JSON.stringify(session.state())).not.toContain(credential);
    await vi.waitFor(() => expect(connection(session, id)).toBe('online'));
  });

  it('never sends a saved token to a changed address', async () => {
    const a = await startInstance('a', 'token-a');
    const other = await startInstance('other', 'token-other');
    const { session, store } = startSession([a.stored]);
    const moved = { id: 'a', label: 'a', url: other.stored.url, token: '' };
    await expect(session.test(moved)).rejects.toThrow('new address');
    await expect(session.save(moved, null)).rejects.toThrow('new address');
    expect(other.calls).toEqual([]);
    expect(store.list()).toEqual([a.stored]);
  });

  it('keeps the shown instance connected and its status through a rename', async () => {
    const a = await startInstance('a', 'token-a');
    const { session, reload } = startSession([a.stored]);
    session.select('a');
    await waitOnline(session, 'a');
    await session.save({ id: 'a', label: 'Renamed', url: a.stored.url, token: '' }, null);
    expect(session.state().instances[0]).toMatchObject({ label: 'Renamed', connection: 'online' });
    expect(reload).toHaveBeenCalledOnce();
  });

  it('reports a rename as saved when the link finishes meanwhile', async () => {
    const a = await startInstance('a', 'token-a');
    const { session, store } = startSession([a.stored]);
    const save = store.save.getMockImplementation()!;
    let finishClaim: (() => void) | undefined;
    store.save.mockImplementation(async (next) => {
      if (next[0]?.linked && !finishClaim) await new Promise<void>((resolve) => { finishClaim = resolve; });
      await save(next);
    });
    session.start();
    await vi.waitFor(() => expect(finishClaim).toBeDefined());
    const renamed = session.save({ id: 'a', label: 'Renamed', url: a.stored.url, token: '' }, null);
    finishClaim!();
    await expect(renamed).resolves.toMatchObject({ outcome: 'saved' });
    expect(store.list()[0]).toMatchObject({ label: 'Renamed', linked: true });
  });

  it('removing the shown instance switches back to this Spillway', async () => {
    const a = await startInstance('a', 'token-a');
    const { session, reload } = startSession([a.stored]);
    session.select('a');
    const state = await session.remove('a');
    expect(state).toEqual({ activeId: null, instances: [], nearby: [], nearbyError: null, pairing: null });
    expect(reload).toHaveBeenCalledTimes(2);
    expect(session.route('proxyStatus', [], session.generation())).toBeUndefined();
  });
});
