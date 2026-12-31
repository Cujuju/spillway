import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseWebLoginUrl, webLanId, webLoginUrl, type WebInvite } from '@shared/webAccess';
import type { Handlers } from './ipcHandlers';
import { PIN_ERROR, pinnedFetch, readPin } from './pinnedFetch';
import type { RemoteFetch } from './remoteClient';
import { createRemoteSession } from './remoteSession';
import type { StoredRemoteInstance } from './settingsStore';
import { testCertificate } from './testCertificate';
import type { StoredWebLink } from './webLinks';
import { issueLoginCode, redeemLoginCode } from './webLoginCodes';
import { createWebServer } from './webServer';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const eitherFetch: RemoteFetch = (url, init, pin) => (pin === undefined ? fetch(url, init) : pinnedFetch(url, init, pin));

/** One whole Spillway: a real web server and the links it holds. `desktop: false` is an older headless, which holds none. */
async function startSpillway(name: string, options: { desktop?: boolean; port?: number; fetch?: RemoteFetch; pin?: string } = {}) {
  const { desktop = true } = options;
  let reloads = 0;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-group-'));
  const id = `id-${name}`;
  let remotes: StoredRemoteInstance[] = [];
  let links: StoredWebLink[] = [];
  let accessToken = `token-${name}`;
  let urls: string[] = [];
  let pinned: WebInvite['pinned'];
  let serving = true;
  const session = createRemoteSession({
    store: { list: () => remotes, save: async (next) => { remotes = next; } },
    fetch: options.fetch ?? eitherFetch, machineName: () => name, instanceId: () => id, readPin, emit: () => undefined, reload: () => { reloads++; },
  });
  const invite = async (): Promise<WebInvite | null> => (serving ? { code: issueLoginCode(dir), urls, pinned, instance: id } : null);
  const handlers = {
    webInvite: invite,
    acceptInvite: async (received: WebInvite) => { await session.accept(received, { introduced: true }); },
    proxyStatus: () => name,
  } as unknown as Handlers;
  const server = createWebServer({
    host: '127.0.0.1', port: options.port ?? 0, staticDir: dir, handlers, getAccessToken: () => accessToken,
    links: { list: () => links, save: async (link) => { links = [...links.filter((l) => l.id !== link.id), link]; } },
    redeemLoginCode: (code, use) => redeemLoginCode(dir, code, use),
    instance: () => ({ id, name, linksOthers: desktop, pin: options.pin }),
  });
  const { port } = await server.start();
  const url = `http://127.0.0.1:${port}`;
  urls = [url];
  cleanups.push(async () => { session.dispose(); await server.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    name, url, port, id, session, invite, server,
    reloads: () => reloads,
    token: () => accessToken,
    stopServing: () => { serving = false; },
    linkedTo: () => remotes.map((r) => r.label).sort(),
    remotes: () => remotes,
    setRemotes: (next: StoredRemoteInstance[]) => { remotes = next; },
    links: () => links,
    setUrls: (next: string[]) => { urls = next; },
    rotate: () => { accessToken = `rotated-${name}`; server.revokeTokenAccess(); },
    /** What the app's own Settings page does with a pasted link. */
    async paste(link: string) {
      const added = await session.accept(parseWebLoginUrl(link)!);
      return session.introduce(added.id, { name, invite, accept: null });
    },
    /** Serves only the local network from now on; returns its address, to be called again for another one. */
    async useLan(identity = testCertificate()) {
      const { pin, ...certificate } = identity;
      const lan = { url: `https://127.0.0.1:${await server.listenSecurely({ ...certificate, port: 0 })}`, pin };
      urls = [];
      pinned = { urls: [lan.url], pin };
      return { ...lan, link: webLoginUrl(lan, issueLoginCode(dir)) };
    },
    signInLink: () => webLoginUrl({ url }, issueLoginCode(dir)),
    /** Which Spillway answers through each link, by label. */
    answers: async () => Object.fromEntries(await Promise.all(remotes.map(async (r) => {
      session.select(r.id);
      return [r.label, await session.route('proxyStatus', [], session.generation())] as const;
    }))),
  };
}

describe('linking Spillways into a group', () => {
  it('lets any desktop control every machine after each one is linked once', async () => {
    const [a, b, c] = [await startSpillway('a'), await startSpillway('b'), await startSpillway('c')];
    const server = await startSpillway('server', { desktop: false });
    expect(await a.paste(b.signInLink())).toEqual([]);
    const outdated = ['server needs an update before it can control the others'];
    expect(await a.paste(server.signInLink())).toEqual(outdated);
    expect(await a.paste(c.signInLink())).toEqual(outdated);

    expect(a.linkedTo()).toEqual(['b', 'c', 'server']);
    expect(b.linkedTo()).toEqual(['a', 'c', 'server']);
    expect(c.linkedTo()).toEqual(['a', 'b', 'server']);
    expect(server.linkedTo()).toEqual([]);
    for (const machine of [a, b, c, server]) machine.rotate();
    expect(await c.answers()).toEqual({ a: 'a', b: 'b', server: 'server' });
  });

  it('keeps working links as they are when linking everything again', async () => {
    const [a, b] = [await startSpillway('a'), await startSpillway('b')];
    await a.paste(b.signInLink());
    const before = [a.remotes(), b.remotes(), a.links(), b.links()];
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await a.session.introduce(null, { name: 'a', invite: a.invite, accept: null })).toEqual([]);
    await a.paste(b.signInLink());
    expect([a.remotes(), b.remotes(), a.links(), b.links()]).toEqual(before);
    expect([a.links().length, b.links().length]).toEqual([1, 1]);
  });

  it('spends the code of a sign-in link pasted for a Spillway that is already linked', async () => {
    const [a, b, other] = [await startSpillway('a'), await startSpillway('b'), await startSpillway('other')];
    await a.paste(b.signInLink());
    const before = a.remotes();
    const link = b.signInLink();
    await a.paste(link);
    expect(a.remotes()).toEqual(before);
    expect(await a.answers()).toEqual({ b: 'b' });
    await expect(other.session.accept(parseWebLoginUrl(link)!)).rejects.toThrow('expired or was already used');
  });

  it('replaces a link the other side removed, keeping its name', async () => {
    const [a, b] = [await startSpillway('a'), await startSpillway('b')];
    await a.paste(b.signInLink());
    const [saved] = a.remotes();
    a.setRemotes([{ ...saved!, label: 'Renamed', token: 'removed-there' }]);
    await a.paste(b.signInLink());
    expect(a.remotes()).toEqual([{ ...saved!, label: 'Renamed', token: expect.not.stringContaining('removed-there') }]);
    expect(await a.answers()).toEqual({ Renamed: 'b' });
  });

  it('refuses its own link and a spent one', async () => {
    const [a, b] = [await startSpillway('a'), await startSpillway('b')];
    await expect(a.paste(a.signInLink())).rejects.toThrow('That is this Spillway');
    const link = b.signInLink();
    await a.paste(link);
    a.setRemotes([]);
    await expect(a.paste(link)).rejects.toThrow('expired or was already used');
    expect(a.remotes()).toEqual([]);
  });

  it('skips an address where a different Spillway answers, and never sends it the code', async () => {
    const [a, b, other] = [await startSpillway('a'), await startSpillway('b'), await startSpillway('other')];
    b.setUrls([other.url, b.url]);
    await a.session.accept((await b.invite())!);
    expect(a.remotes()).toMatchObject([{ label: 'b', url: b.url }]);
    expect(other.links()).toEqual([]);
    b.setUrls([other.url]);
    a.setRemotes([]);
    await expect(a.session.accept((await b.invite())!)).rejects.toThrow('another one answered');
  });

  it('links the reachable machines and names the pairs that failed', async () => {
    const [a, b, c] = [await startSpillway('a'), await startSpillway('b'), await startSpillway('c')];
    await a.paste(b.signInLink());
    // b answers a, but hands out an address nobody can reach.
    b.setUrls(['http://127.0.0.1:1']);
    const problems = await a.paste(c.signInLink());
    expect(problems).toEqual([expect.stringMatching(/^c couldn't link b: Couldn't reach that Spillway/)]);
    expect(b.linkedTo()).toEqual(['a', 'c']);
    expect(c.linkedTo()).toEqual(['a']);
  });
});

describe('linking over the local network', () => {
  const found = (pin: string, url: string) => ({ id: webLanId(pin), name: 'found', port: Number(new URL(url).port), hosts: ['127.0.0.1'] });

  it('links and introduces by certificate', async () => {
    const [a, b, c] = [await startSpillway('a'), await startSpillway('b'), await startSpillway('c')];
    const lans = [await a.useLan(), await b.useLan(), await c.useLan()] as const;
    expect(await a.paste(lans[1].link)).toEqual([]);
    expect(await a.paste(lans[2].link)).toEqual([]);
    expect(b.remotes()).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'c', url: lans[2].url, pin: lans[2].pin })]));
    expect(await c.answers()).toEqual({ a: 'a', b: 'b' });
  });

  it('gives nothing to a computer with another certificate', async () => {
    const [a, b, fake] = [await startSpillway('a'), await startSpillway('b'), await startSpillway('fake')];
    const { pin } = await b.useLan();
    const { url } = await fake.useLan();
    await expect(a.session.accept({ code: 'code', instance: null, urls: [], pinned: { urls: [url], pin } })).rejects.toThrow(PIN_ERROR);
    expect(a.remotes()).toEqual([]);
  });

  it('follows a linked computer to its new address, but no impostor', async () => {
    const gone = new Set<string>();
    const a = await startSpillway('a', { fetch: (url, init, pin) => (gone.has(new URL(url).origin) ? Promise.reject(new Error('gone')) : eitherFetch(url, init, pin)) });
    const [b, fake] = [await startSpillway('b'), await startSpillway('fake')];
    const identity = testCertificate();
    const old = await b.useLan(identity);
    a.session.setNearby([found(old.pin, old.url)], null);
    expect(a.session.state().nearby).toMatchObject([{ id: webLanId(old.pin) }]);
    await a.paste(old.link);
    const [saved] = a.remotes();
    expect(a.session.state()).toMatchObject({ nearby: [], instances: [{ label: 'b', pinned: true }] });

    gone.add(old.url);
    a.session.start();
    await vi.waitFor(() => expect(a.session.state().instances[0]!.connection).toBe('offline'));
    const impostor = await fake.useLan();
    a.session.setNearby([found(old.pin, impostor.url)], null);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(a.remotes()).toEqual([saved]);

    const moved = await b.useLan(identity);
    a.session.setNearby([found(old.pin, moved.url)], null);
    await vi.waitFor(() => expect(a.session.state().instances[0]).toMatchObject({ url: moved.url, connection: 'online' }));
    expect(a.remotes()).toEqual([{ ...saved, url: moved.url }]);
  });

  it('recognises a computer linked over Tailscale among those found', async () => {
    const pin = 'ab'.repeat(32);
    const [a, b] = [await startSpillway('a'), await startSpillway('b', { pin })];
    a.session.setNearby([found(pin, 'https://127.0.0.1:1')], null);
    expect(a.session.state().nearby).toHaveLength(1);
    await a.paste(b.signInLink());
    await vi.waitFor(() => expect(a.session.state()).toMatchObject({ nearby: [], instances: [{ label: 'b', pinned: false }] }));
  });
});

/** A fetch whose first request matching `path` waits until released. */
function heldFetch(path: string) {
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  let held = false;
  const fetchOnceHeld: RemoteFetch = async (url, init) => {
    if (!held && url.endsWith(path)) { held = true; reached(); await gate; }
    return fetch(url, init);
  };
  return { fetch: fetchOnceHeld, release, waiting };
}

describe('changes while linking', () => {
  it('keeps an entry for the Spillway it was made for when another takes its address', async () => {
    const a = await startSpillway('a');
    const first = await startSpillway('first');
    await a.paste(first.signInLink());
    const [saved] = a.remotes();
    a.session.select(saved!.id);
    await first.server.close();
    const second = await startSpillway('second', { port: first.port });
    await a.paste(second.signInLink());
    expect(a.remotes()).toEqual([saved, expect.objectContaining({ label: 'second', url: first.url, instance: second.id })]);
    expect(a.session.state().activeId).toBe(saved!.id);
  });

  it('reloads the open page when its entry turns out to be a different Spillway', async () => {
    const [a, b] = [await startSpillway('a'), await startSpillway('b')];
    a.setRemotes([{ id: 'old', label: 'Old', url: b.url, token: 'unknown' }]);
    a.session.select('old');
    const page = a.session.generation();
    await a.paste(b.signInLink());
    expect(a.remotes()).toMatchObject([{ id: 'old', label: 'Old', instance: b.id }]);
    expect(a.session.generation()).not.toBe(page);
    expect(a.reloads()).toBe(2);
  });

  it('sends nothing to a member removed while the others were being asked', async () => {
    const hold = heldFetch('/api/rpc/webInvite');
    const a = await startSpillway('a', { fetch: hold.fetch });
    const [b, c] = [await startSpillway('b'), await startSpillway('c')];
    await a.session.accept((await b.invite())!);
    await a.session.accept((await c.invite())!);
    const introducing = a.session.introduce(null, null);
    await hold.waiting;
    for (const { id } of a.remotes()) await a.session.remove(id);
    hold.release();
    const problems = await introducing;
    expect(problems.join()).toContain('changed or removed');
    expect([b.linkedTo(), c.linkedTo()].flat()).toHaveLength(problems.length === 2 ? 0 : 1);
  });

  it('never leaves a claim and a link fighting over one credential', async () => {
    const hold = heldFetch('/api/auth/link');
    const a = await startSpillway('a', { fetch: hold.fetch });
    const b = await startSpillway('b');
    a.setRemotes([{ id: 'b', label: 'b', url: b.url, token: b.token(), instance: b.id }]);
    a.session.start();
    await hold.waiting;
    const linking = a.session.accept((await b.invite())!);
    await new Promise((resolve) => setTimeout(resolve, 100));
    hold.release();
    await linking;
    await vi.waitFor(() => expect(a.remotes()).toMatchObject([{ linked: true }]));
    b.rotate();
    expect(await a.answers()).toEqual({ b: 'b' });
  });

  it.each(['remove', 'rename'] as const)('respects a %s made while a broken link is being repaired', async (change) => {
    const hold = heldFetch('/api/auth/link');
    const a = await startSpillway('a', { fetch: hold.fetch });
    const b = await startSpillway('b');
    a.setRemotes([{ id: 'b', label: 'b', url: b.url, token: 'removed-there', linked: true, instance: b.id }]);
    const linking = a.session.accept((await b.invite())!);
    const outcome = linking.then(() => 'linked', (error: Error) => error.message);
    await hold.waiting;
    if (change === 'remove') await a.session.remove('b');
    else await a.session.save({ id: 'b', label: 'Renamed', url: b.url, token: '' }, null);
    hold.release();
    expect(await outcome).toBe(change === 'remove' ? 'Not linked: it was changed or removed here meanwhile' : 'linked');
    expect(a.linkedTo()).toEqual(change === 'remove' ? [] : ['Renamed']);
  });

  it('refuses to add itself or an already linked Spillway by access token', async () => {
    const [a, b] = [await startSpillway('a'), await startSpillway('b')];
    await a.paste(b.signInLink());
    const add = (target: typeof a) => a.session.save({ id: null, label: 'Again', url: target.url.replace('127.0.0.1', 'localhost'), token: target.token() }, null);
    await expect(add(b)).rejects.toThrow('already linked as “b”');
    await expect(add(a)).rejects.toThrow('That is this Spillway');
    expect(a.linkedTo()).toEqual(['b']);
  });

  it.each(['a new entry', 'a corrected token', 'the shown entry moved to another machine'])('links the others too when saving %s', async (kind) => {
    const [a, b, c, old] = [await startSpillway('a'), await startSpillway('b'), await startSpillway('c'), await startSpillway('old')];
    await a.paste(b.signInLink());
    const self = { name: 'a', invite: a.invite, accept: null };
    let id: string | null = null;
    if (kind === 'a corrected token') {
      const wrong = await a.session.save({ id: null, label: 'c', url: c.url, token: 'wrong' }, self);
      expect(wrong).toEqual({ id: expect.any(String), outcome: 'unlinked', problems: [] });
      id = wrong.id;
    }
    if (kind.startsWith('the shown')) {
      id = (await a.session.save({ id: null, label: 'old', url: old.url, token: old.token() }, self)).id;
      a.session.select(id);
    }
    expect(await a.session.save({ id, label: 'c', url: c.url, token: c.token() }, self)).toEqual({ id: id ?? expect.any(String), outcome: 'linked', problems: [] });
    expect(b.linkedTo()).toEqual(expect.arrayContaining(['a', 'c']));
    expect(c.linkedTo()).toEqual(['a', 'b']);
  });

  it('introduces nobody when only the name changes', async () => {
    const [a, b, c] = [await startSpillway('a'), await startSpillway('b'), await startSpillway('c')];
    await a.session.accept((await b.invite())!);
    await a.session.accept((await c.invite())!);
    const { id } = a.remotes()[0]!;
    expect(await a.session.save({ id, label: 'Renamed', url: b.url, token: '' }, { name: 'a', invite: a.invite, accept: null })).toEqual({ id, outcome: 'saved', problems: [] });
    expect([b.linkedTo(), c.linkedTo()]).toEqual([[], []]);
  });

  it('says when a computer cannot be controlled by the others', async () => {
    const [a, b] = [await startSpillway('a'), await startSpillway('b')];
    a.stopServing();
    expect(await a.paste(b.signInLink())).toEqual([expect.stringContaining("Other computers can't control a")]);
  });
});

/** A fetch that reaches the server, but whose replies are lost while `lost` says so. */
function lossyFetch() {
  const control = { lost: (_path: string): boolean => false };
  const lossy: RemoteFetch = async (url, init) => {
    const response = await fetch(url, init);
    if (!control.lost(new URL(url).pathname)) return response;
    await response.text();
    throw new Error('Reply lost');
  };
  return { fetch: lossy, control };
}

describe('losing replies while linking', () => {
  it('recovers a working link whose replacement was never confirmed', async () => {
    const { fetch: lossy, control } = lossyFetch();
    const [a, b] = [await startSpillway('a', { fetch: lossy }), await startSpillway('b')];
    await a.paste(b.signInLink());
    const invite = (await b.invite())!;
    // Only the first look at the address, which picks it, gets through.
    let probes = 0;
    control.lost = (path) => path !== '/api/auth/status' || ++probes > 1;
    await expect(a.session.accept(invite)).rejects.toThrow("Couldn't confirm the link");
    control.lost = () => false;
    b.rotate();
    a.session.start();
    await vi.waitFor(() => expect(a.remotes()).toEqual([{ id: expect.any(String), label: 'b', url: b.url, token: expect.any(String), linked: true, instance: b.id }]));
    expect(await a.answers()).toEqual({ b: 'b' });
    expect(b.links()).toHaveLength(1);
  });

  it('finishes an unconfirmed move only at the new address', async () => {
    const { fetch: lossy, control } = lossyFetch();
    const sent: { url: string; bearer: string | null }[] = [];
    const a = await startSpillway('a', { fetch: (url, init) => {
      sent.push({ url, bearer: new Headers(init?.headers).get('authorization') });
      return lossy(url, init);
    } });
    const [old, b] = [await startSpillway('old'), await startSpillway('b')];
    await old.server.close();
    a.setRemotes([{ id: 'b', label: 'b', url: old.url, token: 'worked-there', linked: true, instance: b.id }]);
    const invite = (await b.invite())!;
    let probes = 0;
    control.lost = (path) => path !== '/api/auth/status' || ++probes > 1;
    await expect(a.session.accept(invite)).rejects.toThrow("Couldn't confirm the link");
    expect(a.remotes()).toMatchObject([{ url: old.url, token: 'worked-there' }]);
    control.lost = () => false;
    await startSpillway('other', { port: old.port });
    a.session.start();
    await vi.waitFor(() => expect(a.remotes()).toEqual([{ id: 'b', label: 'b', url: b.url, token: expect.any(String), linked: true, instance: b.id }]));
    expect(new Set(sent.filter(({ url }) => url.startsWith(old.url)).map(({ bearer }) => bearer))).toEqual(new Set(['Bearer worked-there']));
    expect(await a.answers()).toEqual({ b: 'b' });
  });

  it('gives an unconfirmed credential to no other Spillway at the same address', async () => {
    const [a, first] = [await startSpillway('a'), await startSpillway('first')];
    a.setRemotes([{ id: 'b', label: 'b', url: first.url, token: 'gone', linked: true, pending: 'p'.repeat(43), instance: first.id }]);
    await first.server.close();
    const second = await startSpillway('second', { port: first.port });
    const before = a.remotes();
    a.session.start();
    await vi.waitFor(() => expect(a.session.state().instances).toMatchObject([{ connection: 'unauthorized' }]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(a.remotes()).toEqual(before);
    expect(second.links()).toEqual([]);
  });

  it('recovers when a gateway error hides that the link was registered', async () => {
    let failing = false;
    let probes = 0;
    const a = await startSpillway('a', { fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (!failing || (url.endsWith('/api/auth/status') && ++probes === 1)) return response;
      await response.text();
      return new Response('Bad gateway', { status: 502 });
    } });
    const b = await startSpillway('b');
    await a.paste(b.signInLink());
    const invite = (await b.invite())!;
    failing = true;
    await expect(a.session.accept(invite)).rejects.toThrow("Couldn't confirm the link");
    failing = false;
    a.session.start();
    await vi.waitFor(() => expect(a.remotes()[0]!.pending).toBeUndefined());
    expect(await a.answers()).toEqual({ b: 'b' });
  });

  it('keeps a first link whose reply was lost, and finishes it later', async () => {
    const { fetch: lossy, control } = lossyFetch();
    const [a, b] = [await startSpillway('a', { fetch: lossy }), await startSpillway('b')];
    let probes = 0;
    control.lost = (path) => path !== '/api/auth/status' || ++probes > 1;
    await expect(a.paste(b.signInLink())).rejects.toThrow("Couldn't confirm the link");
    expect(a.session.state().instances).toMatchObject([{ linked: false }]);
    control.lost = () => false;
    a.session.start();
    await vi.waitFor(() => expect(a.session.state().instances).toMatchObject([{ linked: true }]));
    expect(await a.answers()).toEqual({ [a.linkedTo()[0]!]: 'b' });
  });

  it('keeps a working link when the new code is refused', async () => {
    const [a, b] = [await startSpillway('a'), await startSpillway('b')];
    a.setRemotes([{ id: 'b', label: 'b', url: b.url, token: 'removed-there', linked: true, instance: b.id }]);
    const before = a.remotes();
    await expect(a.session.accept({ ...(await b.invite())!, code: 'spent' })).rejects.toThrow('expired or was already used');
    expect(a.remotes()).toEqual(before);
  });
});

describe('one entry per Spillway', () => {
  it('stays removed when removed while an invite waits for its credential', async () => {
    const hold = heldFetch('/api/auth/link');
    const a = await startSpillway('a', { fetch: hold.fetch });
    const b = await startSpillway('b');
    a.setRemotes([{ id: 'b', label: 'b', url: b.url, token: b.token(), instance: b.id }]);
    a.session.start();
    await hold.waiting;
    const outcome = a.session.accept((await b.invite())!).then(() => 'linked', (error: Error) => error.message);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await a.session.remove('b');
    hold.release();
    expect(await outcome).toContain('changed or removed');
    expect(a.remotes()).toEqual([]);
  });

  it('stays removed when removed while an invite looks for its address', async () => {
    const hold = heldFetch('/api/auth/status');
    const a = await startSpillway('a', { fetch: hold.fetch });
    const b = await startSpillway('b');
    a.setRemotes([{ id: 'b', label: 'b', url: b.url, token: 'removed-there', linked: true, instance: b.id }]);
    const outcome = a.session.accept((await b.invite())!).then(() => 'linked', (error: Error) => error.message);
    await hold.waiting;
    await a.session.remove('b');
    hold.release();
    expect(await outcome).toContain('changed or removed');
    expect(a.remotes()).toEqual([]);
    expect(b.links()).toEqual([]);
  });

  it('gives no credential before it knows which Spillway answers', async () => {
    const a = await startSpillway('a', { fetch: (url, init) => (url.endsWith('/api/auth/status') ? Promise.reject(new Error('Timed out')) : fetch(url, init)) });
    a.setRemotes([{ id: 'self', label: 'Self', url: a.url, token: a.token() }]);
    a.session.select('self');
    await vi.waitFor(() => expect(a.session.state().instances).toMatchObject([{ connection: 'online' }]));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(a.links()).toEqual([]);
  });

  it.each(['a', 'b'] as const)('gives no credential to an entry saved offline that turns out to be %s', async (name) => {
    let online = false;
    const a = await startSpillway('a', { fetch: (url, init) => (online || !url.includes('localhost') ? fetch(url, init) : Promise.reject(new Error('Offline'))) });
    const b = await startSpillway('b');
    await a.paste(b.signInLink());
    const target = name === 'a' ? a : b;
    const links = target.links().length;
    await a.session.save({ id: null, label: 'Later', url: target.url.replace('127.0.0.1', 'localhost'), token: target.token() }, null);
    online = true;
    a.session.start();
    const message = name === 'a' ? 'That is this Spillway' : 'already linked as “b”';
    await vi.waitFor(() => expect(a.session.state().instances[1]).toMatchObject({ linked: false, error: expect.stringContaining(message) }));
    expect(target.links()).toHaveLength(links);
    a.session.select(a.remotes()[1]!.id);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(target.links()).toHaveLength(links);
    expect(a.session.state().instances[1]).toMatchObject({ linked: false });
  });

  it('adds one entry for a token and an invite used at once', async () => {
    const [a, b] = [await startSpillway('a'), await startSpillway('b')];
    const invite = (await b.invite())!;
    await Promise.allSettled([
      a.session.save({ id: null, label: 'Token', url: b.url.replace('127.0.0.1', 'localhost'), token: b.token() }, null),
      a.session.accept(invite),
    ]);
    expect(a.remotes()).toMatchObject([{ instance: b.id, linked: true }]);
    expect(b.links()).toHaveLength(1);
  });
});

it('notifies online listeners once when an invite establishes a new link', async () => {
  const a = await startSpillway('a'), b = await startSpillway('b');
  const online = vi.fn();
  a.session.onOnline(online);
  const added = await a.session.accept((await b.invite())!);
  expect(online).toHaveBeenCalledWith(added.id);
  a.session.streamState(added.id, 'online', null);
  expect(online).toHaveBeenCalledOnce();
});
