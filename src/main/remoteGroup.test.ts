import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseWebLoginUrl, webLoginUrl, type WebInvite } from '@shared/webAccess';
import type { Handlers } from './ipcHandlers';
import { createRemoteSession } from './remoteSession';
import type { StoredRemoteInstance } from './settingsStore';
import type { StoredWebLink } from './webLinks';
import { issueLoginCode, redeemLoginCode } from './webLoginCodes';
import { createWebServer } from './webServer';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** One whole Spillway: a real web server and the links it holds. `desktop: false` is headless, which holds none. */
async function startSpillway(name: string, { desktop = true } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-group-'));
  const id = `id-${name}`;
  let remotes: StoredRemoteInstance[] = [];
  let links: StoredWebLink[] = [];
  let accessToken = `token-${name}`;
  let urls: string[] = [];
  const session = createRemoteSession({
    store: { list: () => remotes, save: async (next) => { remotes = next; } },
    fetch, machineName: () => name, instanceId: () => id, emit: () => undefined, reload: () => undefined,
  });
  const invite = async (): Promise<WebInvite> => ({ code: issueLoginCode(dir), urls, instance: id });
  const handlers = {
    webInvite: invite,
    acceptInvite: async (received: WebInvite) => { await session.accept(received); },
    proxyStatus: () => name,
  } as unknown as Handlers;
  const server = createWebServer({
    host: '127.0.0.1', port: 0, staticDir: dir, handlers, getAccessToken: () => accessToken,
    links: { list: () => links, save: async (link) => { links = [...links.filter((l) => l.id !== link.id), link]; } },
    redeemLoginCode: (code) => redeemLoginCode(dir, code),
    instance: () => ({ id, name, linksOthers: desktop }),
  });
  const { port } = await server.start();
  const url = `http://127.0.0.1:${port}`;
  urls = [url];
  cleanups.push(async () => { session.dispose(); await server.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    name, url, session, invite, server,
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
    signInLink: () => webLoginUrl(url, issueLoginCode(dir)),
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
    expect(await a.paste(server.signInLink())).toEqual([]);
    expect(await a.paste(c.signInLink())).toEqual([]);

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
    const before = [a.remotes(), b.remotes()];
    expect(await a.session.introduce(null, { name: 'a', invite: a.invite, accept: null })).toEqual([]);
    await a.paste(b.signInLink());
    expect([a.remotes(), b.remotes()]).toEqual(before);
    expect([a.links().length, b.links().length]).toEqual([1, 1]);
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
    await expect(a.paste(a.signInLink())).rejects.toThrow('for this Spillway');
    const link = b.signInLink();
    await a.paste(link);
    a.setRemotes([]);
    await expect(a.paste(link)).rejects.toThrow('expired or was already used');
    expect(a.remotes()).toEqual([]);
  });

  it('skips an address where a different Spillway answers, and never sends it the code', async () => {
    const [a, b, other] = [await startSpillway('a'), await startSpillway('b'), await startSpillway('other')];
    b.setUrls([other.url, b.url]);
    await a.session.accept(await b.invite());
    expect(a.remotes()).toMatchObject([{ label: 'b', url: b.url }]);
    expect(other.links()).toEqual([]);
    b.setUrls([other.url]);
    a.setRemotes([]);
    await expect(a.session.accept(await b.invite())).rejects.toThrow('another one answered');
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
