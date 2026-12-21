import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EVENTS } from '@shared/ipcChannels';
import type { Handlers } from './ipcHandlers';
import { createRemoteSession, STALE_PAGE_ERROR, type RemoteSession } from './remoteSession';
import type { StoredRemoteInstance } from './settingsStore';
import { createWebServer, type WebServer } from './webServer';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A real Spillway web server whose handlers name the instance answering. */
async function startInstance(name: string, token: string) {
  const staticDir = mkdtempSync(path.join(os.tmpdir(), 'spillway-remote-'));
  const calls: { method: string; args: unknown[] }[] = [];
  const handlers = new Proxy({}, {
    get: (_t, method: string) => (...args: unknown[]) => { calls.push({ method, args }); return { instance: name, method }; },
  }) as unknown as Handlers;
  const server = createWebServer({ host: '127.0.0.1', port: 0, staticDir, handlers, getAccessToken: () => token });
  const { port } = await server.start();
  cleanups.push(async () => { await server.close(); rmSync(staticDir, { recursive: true, force: true }); });
  return { server, calls, stored: { id: name, label: name, url: `http://127.0.0.1:${port}`, token } satisfies StoredRemoteInstance };
}

function startSession(list: StoredRemoteInstance[]) {
  const emitted: { channel: string; payload: unknown }[] = [];
  const reload = vi.fn();
  const store = { list: () => list, save: vi.fn(async (next: StoredRemoteInstance[]) => { list = next; }) };
  const session = createRemoteSession({ store, fetch: (url, init) => fetch(url, init), emit: (channel, payload) => emitted.push({ channel, payload }), reload });
  cleanups.push(() => session.dispose());
  return { session, emitted, reload, store };
}

const instanceEvents = (emitted: { channel: string; payload: unknown }[]) => emitted.filter((e) => e.channel !== EVENTS.onRemoteInstances);
const connection = (session: RemoteSession, id: string) => session.state().instances.find((i) => i.id === id)?.connection;
const waitOnline = (session: RemoteSession, id: string) => vi.waitFor(() => expect(connection(session, id)).toBe('online'));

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

describe('linking instances', () => {
  it('validates drafts, keeps a saved token on edit, and never exposes tokens', async () => {
    const a = await startInstance('a', 'token-a');
    const { session, store } = startSession([]);
    await expect(session.save({ id: null, label: 'a', url: 'ftp://host', token: 't' })).rejects.toThrow('http');
    await expect(session.save({ id: null, label: 'a', url: a.stored.url, token: ' ' })).rejects.toThrow('access token');
    const added = await session.save({ id: null, label: ' Debian ', url: `${a.stored.url}/`, token: 'token-a' });
    const id = added.instances[0]!.id;
    expect(store.list()).toEqual([{ id, label: 'Debian', url: a.stored.url, token: 'token-a' }]);
    await session.save({ id, label: 'Renamed', url: a.stored.url, token: '' });
    expect(store.list()[0]).toMatchObject({ label: 'Renamed', token: 'token-a' });
    expect(JSON.stringify(session.state())).not.toContain('token-a');
    await vi.waitFor(() => expect(connection(session, id)).toBe('online'));
  });

  it('never sends a saved token to a changed address', async () => {
    const a = await startInstance('a', 'token-a');
    const other = await startInstance('other', 'token-other');
    const { session, store } = startSession([a.stored]);
    const moved = { id: 'a', label: 'a', url: other.stored.url, token: '' };
    await expect(session.test(moved)).rejects.toThrow('new address');
    await expect(session.save(moved)).rejects.toThrow('new address');
    expect(other.calls).toEqual([]);
    expect(store.list()).toEqual([a.stored]);
  });

  it('keeps the shown instance connected and its status through a rename', async () => {
    const a = await startInstance('a', 'token-a');
    const { session, reload } = startSession([a.stored]);
    session.select('a');
    await waitOnline(session, 'a');
    await session.save({ id: 'a', label: 'Renamed', url: a.stored.url, token: '' });
    expect(session.state().instances[0]).toMatchObject({ label: 'Renamed', connection: 'online' });
    expect(reload).toHaveBeenCalledOnce();
  });

  it('removing the shown instance switches back to this Spillway', async () => {
    const a = await startInstance('a', 'token-a');
    const { session, reload } = startSession([a.stored]);
    session.select('a');
    const state = await session.remove('a');
    expect(state).toEqual({ activeId: null, instances: [] });
    expect(reload).toHaveBeenCalledTimes(2);
    expect(session.route('proxyStatus', [], session.generation())).toBeUndefined();
  });
});
