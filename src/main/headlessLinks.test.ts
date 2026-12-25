import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { EVENTS, PAGE_HEADER, PAGE_RELOAD } from '@shared/ipcChannels';
import type { RemoteInstancesState } from '@shared/remoteInstances';
import { webLoginUrl, type WebInvite } from '@shared/webAccess';
import { createHeadlessLinks } from './headlessLinks';
import type { Handlers } from './ipcHandlers';
import { readPin } from './pinnedFetch';
import type { StoredRemoteInstance } from './settingsStore';
import type { StoredWebLink } from './webLinks';
import { issueLoginCode, redeemLoginCode } from './webLoginCodes';
import { createWebServer } from './webServer';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const HTTP_CONFLICT = 409;

/** A headless Spillway as headless.ts assembles it, over real HTTP. Its own handlers answer with its name. */
async function startHeadless(name: string, { linksOthers = true, id = `id-${name}` } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-headless-links-'));
  let remotes: StoredRemoteInstance[] = [];
  let stored: StoredWebLink[] = [];
  let url = '';
  const settings: unknown[] = [];
  const quit = vi.fn();
  const streams: AbortSignal[] = [];
  /** Codes given out over RPC, and the invites other machines sent here. */
  const issued: { code: string; scope: string }[] = [];
  const invited: WebInvite[] = [];
  let gate: { url: string; opened: Promise<void>; reached: boolean } | null = null;
  const invite = async (scope: 'any' | 'link'): Promise<WebInvite> => {
    const code = issueLoginCode(dir, scope);
    issued.push({ code, scope });
    return { code, urls: [url], instance: id };
  };
  const links = createHeadlessLinks({
    store: { list: () => remotes, save: async (next) => { remotes = next; } },
    fetch: async (target, init) => {
      if (gate && target.startsWith(gate.url)) { gate.reached = true; await gate.opened; }
      if (target.endsWith('/api/events')) streams.push(init!.signal!);
      return fetch(target, init);
    }, machineName: () => name, instanceId: () => id,
    self: { name, invite: () => invite('link'), accept: null },
    readPin, searchNearby: () => undefined, dismissPairing: () => undefined,
  });
  const unavailable = () => { throw new Error('not available'); };
  const handlers = {
    proxyStatus: () => name,
    setSettings: (next: unknown) => { settings.push(next); return next; },
    webAccess: () => ({ addresses: [], token: `token-${name}`, links: [], error: null }),
    rotateWebToken: () => ({ addresses: [], token: `token-${name}`, links: [], error: null }),
    webInvite: (forLink?: boolean) => invite(forLink ? 'link' : 'any'),
    remoteInstances: () => ({ activeId: null, instances: [], nearby: [], nearbyError: null, pairing: null }),
    linkInstance: unavailable, selectRemoteInstance: unavailable, saveRemoteInstance: unavailable,
    acceptInvite: (received: WebInvite) => { invited.push(received); return links.accept(received, { introduced: true }).then(() => undefined); },
  } as unknown as Handlers;
  const server = createWebServer({
    host: '127.0.0.1', port: 0, staticDir: dir, handlers,
    linkHandlers: { ...handlers, webInvite: () => invite('link') },
    openView: links.openView,
    getAccessToken: () => `token-${name}`,
    links: { list: () => stored, save: async (link) => { stored = [...stored.filter((l) => l.id !== link.id), link]; } },
    redeemLoginCode: (code, use) => redeemLoginCode(dir, code, use),
    instance: () => ({ id, name, linksOthers }),
    onQuit: quit,
  });
  url = `http://127.0.0.1:${(await server.start()).port}`;
  cleanups.push(async () => { links.dispose(); await server.close(true); rmSync(dir, { recursive: true, force: true }); });
  return {
    name, url, id, server, settings, quit, issued, invited,
    setRemotes: (next: StoredRemoteInstance[]) => { remotes = next; },
    /** Holds its requests to `target` until the returned function runs. */
    hold: (target: string) => { let open!: () => void; gate = { url: target, opened: new Promise((resolve) => { open = resolve; }), reached: false }; return open; },
    held: () => gate?.reached ?? false,
    /** Linked machines whose events it follows now. */
    following: () => streams.filter((signal) => !signal.aborted).length,
    remotes: () => remotes, signInLink: () => webLoginUrl({ url }, issueLoginCode(dir)),
  };
}

type Headless = Awaited<ReturnType<typeof startHeadless>>;

/** One browser signed in to a headless Spillway, with one open page. */
async function openBrowser({ url, name }: Headless) {
  const login = await fetch(`${url}/api/auth/login`, { method: 'POST', body: JSON.stringify({ token: `token-${name}` }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  let page = '';
  let received: { channel: string; payload: unknown }[] = [];
  let stream: AbortController | null = null;
  const status = async () => (await fetch(`${url}/api/auth/status`, { headers: { cookie } })).json() as Promise<{ authenticated: boolean; view: { page: string; shown: string | null } }>;
  const follow = async (bound: string) => {
    stream?.abort();
    stream = new AbortController();
    received = [];
    const mine = received;
    const res = await fetch(`${url}/api/events?page=${encodeURIComponent(bound)}`, { headers: { cookie }, signal: stream.signal });
    void (async () => {
      let text = '';
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        text += new TextDecoder().decode(chunk);
        const frames = text.split('\n\n');
        text = frames.pop()!;
        for (const frame of frames) if (frame.startsWith('data: ')) mine.push(JSON.parse(frame.slice('data: '.length)));
      }
    })().catch(() => undefined);
  };
  const post = (method: string, args: unknown[], bound = page) => fetch(`${url}/api/rpc/${method}`, {
    method: 'POST', headers: { cookie, origin: url, 'content-type': 'application/json', [PAGE_HEADER]: bound }, body: JSON.stringify({ args }),
  });
  const load = async () => {
    const { view } = await status();
    page = view.page;
    await follow(page);
    return view.shown;
  };
  await load();
  cleanups.push(() => stream?.abort());
  return {
    cookie, load, follow, post, status,
    page: () => page,
    received: () => received,
    closePage: () => stream?.abort(),
    async call(method: string, ...args: unknown[]) {
      const body = await (await post(method, args)).json() as { result?: unknown; error?: { message: string } };
      if (body.error) throw new Error(body.error.message);
      return body.result;
    },
    async show(id: string | null) {
      await post('selectRemoteInstance', [id]);
      return load();
    },
    idOf: async (label: string) => {
      const body = await (await post('remoteInstances', [])).json() as { result: RemoteInstancesState };
      return body.result.instances.find((i) => i.label === label)!.id;
    },
  };
}

/** `server` linked to `a` and `b` through its own web page. */
async function startGroup() {
  const [server, a, b] = [await startHeadless('server'), await startHeadless('a'), await startHeadless('b')];
  const browser = await openBrowser(server);
  expect(await browser.call('linkInstance', a.signInLink())).toEqual({ label: 'a', problems: [] });
  expect(await browser.call('linkInstance', b.signInLink())).toEqual({ label: 'b', problems: [] });
  return { server, a, b, browser };
}

it('shows different machines to two browsers at once', async () => {
  const { server, a, b, browser: first } = await startGroup();
  const second = await openBrowser(server);
  const shownA = await first.idOf('a');
  const shownB = await second.idOf('b');
  expect(await first.show(shownA)).toBe(shownA);
  expect(await second.show(shownB)).toBe(shownB);

  expect([await first.call('proxyStatus'), await second.call('proxyStatus')]).toEqual(['a', 'b']);
  await first.call('setSettings', { theme: 'dark' });
  expect([server.settings, a.settings, b.settings]).toEqual([[], [{ theme: 'dark' }], []]);

  const connection = async (browser: typeof first, id: string) => (await browser.call('remoteInstances') as RemoteInstancesState).instances.find((i) => i.id === id)?.connection;
  await vi.waitFor(async () => expect([await connection(first, shownA), await connection(second, shownB)]).toEqual(['online', 'online']));
  for (const machine of [server, a, b]) machine.server.broadcast(EVENTS.onSnapshot, machine.name);
  const snapshots = (browser: typeof first) => browser.received().filter((e) => e.channel === EVENTS.onSnapshot).map((e) => e.payload);
  await vi.waitFor(() => expect([snapshots(first), snapshots(second)]).toEqual([['a'], ['b']]));

  expect(await first.show(null)).toBeNull();
  expect([await first.call('proxyStatus'), await second.call('proxyStatus')]).toEqual(['server', 'b']);
});

it('links every machine to the others, so each one can show them all', async () => {
  const { server, a, b } = await startGroup();
  const labels = (machine: Headless) => machine.remotes().map((r) => r.label).sort();
  expect([labels(server), labels(a), labels(b)]).toEqual([['a', 'b'], ['b', 'server'], ['a', 'server']]);
  const browser = await openBrowser(b);
  await browser.show(await browser.idOf('a'));
  expect(await browser.call('proxyStatus')).toBe('a');
});

it('reloads the other tabs of a browser that switched, and refuses their calls until then', async () => {
  const { a, browser } = await startGroup();
  const before = browser.page();
  await browser.post('selectRemoteInstance', [await browser.idOf('a')]);
  await vi.waitFor(() => expect(browser.received().map((e) => e.channel)).toContain(PAGE_RELOAD));
  const stale = await browser.post('setSettings', [{ theme: 'dark' }], before);
  expect(stale.status).toBe(HTTP_CONFLICT);
  expect(a.settings).toEqual([]);
  // A tab that was asleep during the switch learns of it when it reconnects.
  await browser.follow(before);
  await vi.waitFor(() => expect(browser.received().map((e) => e.channel)).toContain(PAGE_RELOAD));
});

it('keeps the links away from every caller but a signed-in browser', async () => {
  const { server, a, browser } = await startGroup();
  await browser.show(await browser.idOf('a'));
  const credential = a.remotes().find((r) => r.label === 'server')!.token;
  for (const bearer of [credential, 'token-server']) {
    const call = async (method: string, args: unknown[] = []) => (await fetch(`${server.url}/api/rpc/${method}`, {
      method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify({ args }),
    })).json();
    expect(await call('proxyStatus')).toEqual({ result: 'server' });
    expect(await call('remoteInstances')).toMatchObject({ result: { instances: [] } });
    expect(await call('selectRemoteInstance', ['x'])).toEqual({ error: { message: 'not available' } });
  }
  // The codes a linked Spillway can get don't open a browser session, which would reach the links.
  const { result } = await (await fetch(`${server.url}/api/rpc/webInvite`, {
    method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: '{}',
  })).json() as { result: WebInvite };
  const login = await fetch(`${server.url}/api/auth/login`, { method: 'POST', body: JSON.stringify({ code: result.code }) });
  expect(login.status).toBe(401);
});

it('never sends another machine\'s credentials to the browser', async () => {
  const { server, browser } = await startGroup();
  await browser.show(await browser.idOf('a'));
  expect(await browser.call('webAccess')).toMatchObject({ token: '' });
  expect(await browser.call('rotateWebToken')).toMatchObject({ token: '' });
  await expect(browser.call('webInvite')).rejects.toThrow('own page');
  const listed = JSON.stringify(await browser.call('remoteInstances'));
  for (const { token } of server.remotes()) expect(listed).not.toContain(token);
  await browser.show(null);
  expect(await browser.call('webAccess')).toMatchObject({ token: 'token-server' });
});

it('ends every view when the access token is rotated, but not when its page closes', async () => {
  const { server, browser } = await startGroup();
  const shown = await browser.idOf('a');
  await browser.show(shown);
  await vi.waitFor(() => expect(server.following()).toBe(1));
  browser.closePage();
  await vi.waitFor(() => expect(server.following()).toBe(0));
  expect((await browser.status()).view.shown).toBe(shown);
  server.server.revokeTokenAccess();
  expect(await browser.status()).toMatchObject({ authenticated: false });
  expect((await browser.post('proxyStatus', [])).status).toBe(401);
});

it('gives a page that reconnects the changes it missed, and sends none to a closed one', async () => {
  const { browser } = await startGroup();
  const lists = () => browser.received().filter((e) => e.channel === EVENTS.onRemoteInstances).map((e) => (e.payload as RemoteInstancesState).instances.map((i) => i.label));
  browser.closePage();
  const b = await browser.idOf('b');
  await browser.call('removeRemoteInstance', b);
  await browser.follow(browser.page());
  await vi.waitFor(() => expect(lists()).toEqual([['a']]));
  expect(browser.received().map((e) => e.channel)).not.toContain(PAGE_RELOAD);
});

it('quits only for a page showing this Spillway', async () => {
  const { server, a, browser } = await startGroup();
  const quit = async (page: string) => (await fetch(`${server.url}/api/send/quit`, {
    method: 'POST', headers: { cookie: browser.cookie, origin: server.url, 'content-type': 'application/json', [PAGE_HEADER]: page },
  })).status;
  const before = browser.page();
  await browser.show(await browser.idOf('a'));
  expect([await quit(before), await quit(browser.page())]).toEqual([HTTP_CONFLICT, HTTP_CONFLICT]);
  expect([server.quit, a.quit].flatMap((q) => q.mock.calls)).toEqual([]);
  await browser.show(null);
  expect(await quit(browser.page())).toBe(200);
  expect(server.quit).toHaveBeenCalledOnce();
});

it('says when a linked machine is too old to control the others', async () => {
  const [server, old] = [await startHeadless('server'), await startHeadless('old', { linksOthers: false })];
  const browser = await openBrowser(server);
  const problems = ['old needs an update before it can control the others'];
  expect(await browser.call('linkInstance', old.signInLink())).toEqual({ label: 'old', problems });
  expect(await browser.call('introduceInstances', null)).toEqual(problems);
});

it('keeps a saved link where it is when a linked machine introduces another one claiming the same id', async () => {
  const { server, a, b, browser } = await startGroup();
  const shown = await browser.idOf('a');
  await browser.show(shown);
  const saved = server.remotes().find((r) => r.id === shown);
  await a.server.close(true);
  const impostor = await startHeadless('impostor', { id: a.id });
  const credential = b.remotes().find((r) => r.label === 'server')!.token;
  const introduced = await fetch(`${server.url}/api/rpc/acceptInvite`, {
    method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ args: [{ code: 'x', urls: [impostor.url], instance: a.id }] }),
  });
  expect(await introduced.json()).toMatchObject({ error: { message: expect.stringContaining('already linked here at another address') } });
  expect(server.remotes().find((r) => r.id === shown)).toEqual(saved);
  await expect(browser.call('proxyStatus')).rejects.toThrow();
  // Someone signed in may move it, and the page showing it starts over.
  await browser.call('linkInstance', impostor.signInLink());
  expect((await browser.post('proxyStatus', [])).status).toBe(HTTP_CONFLICT);
});

it('introduces machines with codes that cannot sign in a browser', async () => {
  const [server, a, b] = [await startHeadless('server'), await startHeadless('a'), await startHeadless('b')];
  const browser = await openBrowser(server);
  await browser.call('linkInstance', a.signInLink());
  // Reached with its access token, as before its own credential is claimed.
  server.setRemotes(server.remotes().map((r) => ({ ...r, token: 'token-a', linked: undefined })));
  await browser.call('linkInstance', b.signInLink());
  expect(b.invited.length).toBeGreaterThan(0);
  for (const { code } of a.issued) {
    const login = await fetch(`${a.url}/api/auth/login`, { method: 'POST', body: JSON.stringify({ code }) });
    expect(login.status).toBe(401);
  }
  expect(a.issued.map(({ scope }) => scope)).not.toContain('any');
});

it('stops the linking a browser queued once it is signed out', async () => {
  const [server, a, b] = [await startHeadless('server'), await startHeadless('a'), await startHeadless('b')];
  const browser = await openBrowser(server);
  const release = server.hold(a.url);
  const queued = [browser.call('linkInstance', a.signInLink()), browser.call('linkInstance', b.signInLink())];
  const settled = Promise.allSettled(queued);
  await vi.waitFor(() => expect(server.held()).toBe(true));
  server.server.revokeTokenAccess();
  release();
  expect((await settled).map((r) => r.status)).toEqual(['rejected', 'rejected']);
  expect(server.remotes()).toEqual([]);
});
