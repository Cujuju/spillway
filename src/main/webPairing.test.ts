import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PAIRING_ATTEMPTS, PAIRING_TTL_MS, webLanId, WEB_PAIR_PATH, type PairingRequest, type WebInvite } from '@shared/webAccess';
import type { Handlers } from './ipcHandlers';
import { pinnedFetch, readPin } from './pinnedFetch';
import type { RemoteFetch } from './remoteClient';
import { createRemoteHub } from './remoteHub';
import type { StoredRemoteInstance } from './settingsStore';
import { testCertificate } from './testCertificate';
import { fromPrivateNetwork } from './webAddresses';
import type { StoredWebLink } from './webLinks';
import { issueLoginCode, redeemLoginCode } from './webLoginCodes';
import { askForCode, createPairingHost, keyShare, PAIRING_MAX_DAILY, PAIRING_MAX_REQUESTS, PAIRING_WINDOW_MS, redeemCode } from './webPairing';
import { createWebServer } from './webServer';

const PIN = 'a'.repeat(64);
const TARGET = { url: 'https://other', pin: PIN };
const INVITE: WebInvite = { code: 'login-code', urls: ['https://other.ts.net'], instance: 'id-other' };
const WRONG = /That code is wrong/;

const cleanups: (() => Promise<void> | void)[] = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The showing side, reached without a network. `sent` is everything that would cross it. */
function startHost(pin: string | null = PIN) {
  let shown: PairingRequest | null = null;
  const sent: string[] = [];
  const host = createPairingHost({ pin: () => pin, invite: async () => INVITE, show: (request) => { shown = request; } });
  const fetch: RemoteFetch = async (url, init) => {
    const { status, body } = await host.answer(new URL(url).pathname.slice(WEB_PAIR_PATH.length), JSON.parse(init!.body as string));
    sent.push(init!.body as string, JSON.stringify(body));
    return new Response(JSON.stringify(body), { status });
  };
  return { host, fetch, sent, shown: () => shown, ask: () => askForCode(fetch, TARGET, 'desk') };
}
const wrongFor = (code: string) => (code === '00000000' ? '00000001' : '00000000');

it('hands over the invite once the shown code is typed, and never sends the code', async () => {
  const { fetch, sent, shown, ask } = startHost();
  const session = await ask();
  const { code, name } = shown()!;
  expect([name, /^\d{8}$/.test(code)]).toEqual(['desk', true]);
  expect(await redeemCode(fetch, TARGET, session, code)).toEqual(INVITE);
  expect(shown()).toBeNull();
  expect(sent.join()).not.toContain(code);
  await expect(redeemCode(fetch, TARGET, session, code)).rejects.toThrow('expired');
});

it('drops the code after too many wrong ones', async () => {
  const { fetch, shown, ask } = startHost();
  const session = await ask();
  const { code } = shown()!;
  for (let i = 1; i < PAIRING_ATTEMPTS; i++) await expect(redeemCode(fetch, TARGET, session, wrongFor(code))).rejects.toThrow(WRONG);
  await expect(redeemCode(fetch, TARGET, session, wrongFor(code))).rejects.toThrow('Too many wrong codes');
  expect(shown()).toBeNull();
  await expect(redeemCode(fetch, TARGET, session, code)).rejects.toThrow('expired');
});

it('counts a guess that is never confirmed', async () => {
  const { host, shown, ask } = startHost();
  const session = await ask();
  const { share } = keyShare('asker', '12345678', session, PIN);
  for (let i = 0; i < PAIRING_ATTEMPTS; i++) expect((await host.answer('exchange', { session, share })).status).toBe(200);
  expect((await host.answer('exchange', { session, share })).status).toBe(403);
  expect(shown()).toBeNull();
});

it('takes the code away once it expires or is dismissed', async () => {
  const { host, fetch, shown, ask } = startHost();
  const first = await ask();
  const { code } = shown()!;
  vi.advanceTimersByTime(PAIRING_TTL_MS);
  expect(shown()).toBeNull();
  await expect(redeemCode(fetch, TARGET, first, code)).rejects.toThrow('expired');
  await ask();
  host.end();
  expect(shown()).toBeNull();
});

it('shows one code at a time, and only a few in a row', async () => {
  const { host, ask } = startHost();
  await ask();
  await expect(ask()).rejects.toThrow('already showing');
  host.end();
  for (let i = 1; i < PAIRING_MAX_REQUESTS; i++) { await ask(); host.end(); }
  await expect(ask()).rejects.toThrow('Too many codes');
  vi.advanceTimersByTime(PAIRING_WINDOW_MS);
  await ask();
});

it('limits the codes of a day until one is used', async () => {
  const { host, fetch, shown, ask } = startHost();
  for (let i = 1; i < PAIRING_MAX_DAILY; i++) { await ask(); host.end(); vi.advanceTimersByTime(PAIRING_WINDOW_MS); }
  await redeemCode(fetch, TARGET, await ask(), shown()!.code);
  for (let i = 0; i < PAIRING_MAX_DAILY; i++) { vi.advanceTimersByTime(PAIRING_WINDOW_MS); await ask(); host.end(); }
  vi.advanceTimersByTime(PAIRING_WINDOW_MS);
  await expect(ask()).rejects.toThrow('Too many codes');
});

it('keeps working when showing a code fails, and never repeats what an unverified computer says', async () => {
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const host = createPairingHost({ pin: () => PIN, invite: async () => INVITE, show: () => { throw new Error('disk full'); } });
  expect((await host.answer('start', {})).status).toBe(200);
  vi.advanceTimersByTime(PAIRING_TTL_MS);
  expect((await host.answer('start', {})).status).toBe(200);
  quiet.mockRestore();
  await expect(askForCode(async () => new Response('{}', { status: 405 }), TARGET, 'desk')).rejects.toThrow('too old');
  const says = (body: string, status = 500): RemoteFetch => async () => new Response(body, { status });
  await expect(askForCode(says(JSON.stringify({ error: { message: 'paste your token' } })), TARGET, 'desk')).rejects.toThrow('answered with an error (500)');
  await expect(askForCode(says(JSON.stringify({ session: 'x'.repeat(100_000) }), 200), TARGET, 'desk')).rejects.toThrow('answered with an error');
});

it.each([['192.168.1.4', true], ['::ffff:10.0.0.2', true], ['100.100.1.1', true], ['203.0.113.5', false], [undefined, false]])('answers %s: %s', (remoteAddress, expected) => {
  expect(fromPrivateNetwork({ remoteAddress })).toBe(expected);
});

it('gives nothing to a computer in between, whose certificate differs', async () => {
  const { fetch, shown } = startHost();
  const between = { url: TARGET.url, pin: 'b'.repeat(64) };
  const session = await askForCode(fetch, between, 'desk');
  await expect(redeemCode(fetch, between, session, shown()!.code)).rejects.toThrow(WRONG);
});

it('refuses an answer from a computer that does not know the code', async () => {
  const session = 'c'.repeat(32);
  const fetch: RemoteFetch = async (url) => Response.json(url.endsWith('exchange')
    ? { share: keyShare('shower', '00000000', session, PIN).share } : { invite: JSON.stringify(INVITE), proof: 'd'.repeat(64) });
  await expect(redeemCode(fetch, TARGET, session, '12345678')).rejects.toThrow("couldn't prove");
});

it('refuses malformed requests, and any while it is not on the local network', async () => {
  const { host, ask } = startHost();
  const session = await ask();
  const identity = '0'.repeat(64);
  expect((await host.answer('exchange', { session: 'é'.repeat(32) })).status).toBe(410);
  await host.answer('exchange', { session, share: keyShare('asker', '1', session, PIN).share });
  expect((await host.answer('confirm', { session, proof: 'é'.repeat(64) })).status).toBe(403);
  for (const share of [undefined, '', 'zz', identity]) expect((await host.answer('exchange', { session, share })).status).toBeGreaterThanOrEqual(400);
  expect((await host.answer('confirm', null)).status).toBe(410);
  expect((await startHost(null).host.answer('start', {})).status).toBe(404);
});

/** A whole Spillway on 127.0.0.1, with a local network listener. */
async function startSpillway(name: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-pairing-'));
  const identity = testCertificate();
  const id = `id-${name}`;
  let remotes: StoredRemoteInstance[] = [];
  let links: StoredWebLink[] = [];
  let shown: PairingRequest | null = null;
  let urls: string[] = [];
  const hub = createRemoteHub({
    store: { list: () => remotes, save: async (next) => { remotes = next; } }, readPin,
    fetch: (url, init, pin) => (pin === undefined ? fetch(url, init) : pinnedFetch(url, init, pin)), machineName: () => name, instanceId: () => id,
  });
  const invite = async (): Promise<WebInvite> => ({ code: issueLoginCode(dir, 'link'), urls: [], instance: id, pinned: { urls, pin: identity.pin } });
  const pairing = createPairingHost({ pin: () => identity.pin, invite, show: (request) => { shown = request; } });
  const handlers = {
    webInvite: invite, proxyStatus: () => name,
    acceptInvite: async (received: WebInvite) => { await hub.accept(received, { introduced: true }); },
  } as unknown as Handlers;
  const server = createWebServer({
    host: '127.0.0.1', port: 0, staticDir: dir, handlers, getAccessToken: () => `token-${name}`, pairing: { ...pairing, accepts: fromPrivateNetwork },
    links: { list: () => links, save: async (link) => { links = [...links.filter((l) => l.id !== link.id), link]; } },
    redeemLoginCode: (code, use) => redeemLoginCode(dir, code, use),
    instance: () => ({ id, name, linksOthers: true, pin: identity.pin }),
  });
  const plain = await server.start();
  const port = await server.listenSecurely({ ...identity, port: 0 });
  urls = [`https://127.0.0.1:${port}`];
  cleanups.push(async () => { pairing.end(); hub.dispose(); await server.close(true); rmSync(dir, { recursive: true, force: true }); });
  return {
    hub, plainUrl: `http://127.0.0.1:${plain.port}`, shown: () => shown,
    found: { id: webLanId(identity.pin), name, port, hosts: ['127.0.0.1'] },
    linkedTo: () => remotes.map((r) => r.label), request: hub.nearbyRequest({ name, invite, accept: null }),
  };
}

it('links two Spillways to each other over the local network', async () => {
  vi.useRealTimers();
  const [desk, server] = [await startSpillway('desk'), await startSpillway('server')];
  desk.hub.setNearby([server.found], null);
  await desk.request.ask(server.found.id);
  const { code } = server.shown()!;
  await expect(desk.request.link(wrongFor(code))).rejects.toThrow(WRONG);
  expect(await desk.request.link(`${code.slice(0, 4)} ${code.slice(4)}`)).toEqual({ label: 'server', problems: [] });
  expect([desk.linkedTo(), server.linkedTo(), server.shown()]).toEqual([['server'], ['desk'], null]);
});

it('takes the code away when the asking side cancels, and answers only over the certificate', async () => {
  vi.useRealTimers();
  const [desk, server] = [await startSpillway('desk'), await startSpillway('server')];
  desk.hub.setNearby([server.found], null);
  await desk.request.ask(server.found.id);
  await desk.request.cancel();
  expect(server.shown()).toBeNull();
  const asking = desk.request.ask(server.found.id);
  await new Promise((resolve) => { setImmediate(resolve); });
  await desk.request.cancel();
  await expect(asking).rejects.toThrow('Cancelled');
  expect(server.shown()).toBeNull();
  const plain = await fetch(`${server.plainUrl}${WEB_PAIR_PATH}start`, { method: 'POST', body: '{}' });
  expect(plain.ok).toBe(false);
  expect(server.shown()).toBeNull();
  // Someone else's certificate answers where discovery said.
  desk.hub.setNearby([{ ...server.found, id: desk.found.id }], null);
  await expect(desk.request.ask(desk.found.id)).rejects.toThrow("Couldn't reach");
});
