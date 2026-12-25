import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { PIN_ERROR, pinnedFetch } from './pinnedFetch';
import { testCertificate } from './testCertificate';

const servers: Server[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const server of servers.splice(0)) { server.close(); server.closeAllConnections(); } });

/** Answers with what it received; `/stream` sends one event and stays open. */
async function serve() {
  const { pin, ...identity } = testCertificate();
  let received = 0;
  let connections = 0;
  let dropped = 0;
  const server = createServer(identity, (req, res) => {
    if (req.url === '/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); return; }
    if (req.url === '/empty') { res.writeHead(204).end(); return; }
    if (req.url === '/drop') { dropped++; req.socket.destroy(); return; }
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => { res.writeHead(201, { 'x-method': req.method }).end(JSON.stringify({ body, authorization: req.headers.authorization })); });
  });
  server.on('secureConnection', (socket) => { connections++; socket.on('data', (chunk) => { received += chunk.length; }); });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  servers.push(server);
  return { url: `https://127.0.0.1:${(server.address() as AddressInfo).port}`, pin, received: () => received, connections: () => connections, dropped: () => dropped };
}

it('reaches the server whose certificate matches', async () => {
  const { url, pin } = await serve();
  const res = await pinnedFetch(`${url}/x`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: 'hé' }, pin);
  expect([res.status, res.headers.get('x-method')]).toEqual([201, 'POST']);
  expect(await res.json()).toEqual({ body: 'hé', authorization: 'Bearer t' });
  expect((await pinnedFetch(`${url}/empty`, undefined, pin)).status).toBe(204);
});

it('sends nothing to a server with another certificate, or without encryption', async () => {
  const { url, received } = await serve();
  const { pin } = testCertificate();
  await expect(pinnedFetch(url, { headers: { authorization: 'Bearer t' } }, pin)).rejects.toThrow(PIN_ERROR);
  expect(received()).toBe(0);
  await expect(pinnedFetch(url.replace('https', 'http'), undefined, pin)).rejects.toThrow('Invalid local network address');
});

it('streams a reply until it is aborted', async () => {
  const { url, pin } = await serve();
  const abort = new AbortController();
  const res = await pinnedFetch(`${url}/stream`, { signal: abort.signal }, pin);
  const reader = res.body!.getReader();
  expect(Buffer.from((await reader.read()).value!).toString()).toBe('data: 1\n\n');
  const next = reader.read();
  abort.abort();
  await expect(next).rejects.toThrow();
  await expect(pinnedFetch(url, { signal: abort.signal }, pin)).rejects.toThrow();
});

const text = async (url: string, pin: string, init?: RequestInit) => (await pinnedFetch(url, init, pin)).text();

it('keeps the connection for the next request, and replaces it once idle too long', async () => {
  const { url, pin, connections } = await serve();
  for (let i = 0; i < 3; i++) await text(url, pin, { method: 'POST', body: `${i}` });
  expect(connections()).toBe(1);
  // As after sleep: the clock moved on, but no timer ran.
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
  await text(url, pin);
  expect(connections()).toBe(2);
});

it('never reuses a connection for another pin or address', async () => {
  const [a, b] = [await serve(), await serve()];
  await text(a.url, a.pin);
  const sent = a.received();
  await expect(pinnedFetch(a.url, { headers: { authorization: 'Bearer t' } }, b.pin)).rejects.toThrow(PIN_ERROR);
  await expect(pinnedFetch(b.url, undefined, a.pin)).rejects.toThrow(PIN_ERROR);
  expect([a.received(), b.received()]).toEqual([sent, 0]);
});

it('never repeats a request that failed on a kept connection', async () => {
  const { url, pin, dropped, connections } = await serve();
  await text(url, pin);
  await expect(pinnedFetch(`${url}/drop`, { method: 'POST', body: '1' }, pin)).rejects.toThrow();
  expect([dropped(), connections()]).toEqual([1, 1]);
  await text(url, pin);
  expect(connections()).toBe(2);
});

it('leaves a reused connection alone when an earlier, finished request is aborted', async () => {
  const { url, pin, connections } = await serve();
  const earlier = new AbortController();
  await text(url, pin, { signal: earlier.signal });
  const later = new AbortController();
  const reader = (await pinnedFetch(`${url}/stream`, { signal: later.signal }, pin)).body!.getReader();
  await reader.read();
  expect(connections()).toBe(1);
  const next = reader.read();
  earlier.abort();
  expect(await Promise.race([next.catch(() => 'ended'), new Promise((resolve) => { setTimeout(resolve, 50, 'open'); })])).toBe('open');
  later.abort();
  await expect(next).rejects.toThrow();
});

it('reports why connecting was aborted', async () => {
  const { url, pin } = await serve();
  const abort = new AbortController();
  const pending = pinnedFetch(url, { signal: abort.signal }, pin);
  abort.abort(new Error('Too late'));
  await expect(pending).rejects.toThrow('Too late');
});
