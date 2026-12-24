import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, expect, it } from 'vitest';
import { PIN_ERROR, pinnedFetch } from './pinnedFetch';
import { testCertificate } from './testCertificate';

const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) { server.close(); server.closeAllConnections(); } });

/** Answers with what it received; `/stream` sends one event and stays open. */
async function serve() {
  const { pin, ...identity } = testCertificate();
  let received = 0;
  const server = createServer(identity, (req, res) => {
    if (req.url === '/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); return; }
    if (req.url === '/empty') { res.writeHead(204).end(); return; }
    if (req.url === '/gzip') {
      const packed = gzipSync('hé'.repeat(1_000));
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': packed.length, 'x-accepted': req.headers['accept-encoding'] ?? '' }).end(packed);
      return;
    }
    if (req.url === '/cut') { res.writeHead(200, { 'content-encoding': 'gzip' }); res.write(gzipSync('hé').subarray(0, 12), () => res.destroy()); return; }
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => { res.writeHead(201, { 'x-method': req.method }).end(JSON.stringify({ body, authorization: req.headers.authorization })); });
  });
  server.on('secureConnection', (socket) => socket.on('data', (chunk) => { received += chunk.length; }));
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  servers.push(server);
  return { url: `https://127.0.0.1:${(server.address() as AddressInfo).port}`, pin, received: () => received };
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

it('asks for compressed replies and decodes them', async () => {
  const { url, pin } = await serve();
  const res = await pinnedFetch(`${url}/gzip`, undefined, pin);
  expect(['x-accepted', 'content-encoding', 'content-length'].map((name) => res.headers.get(name))).toEqual(['gzip', null, null]);
  expect(await res.text()).toBe('hé'.repeat(1_000));
  await expect((await pinnedFetch(`${url}/cut`, undefined, pin)).text()).rejects.toThrow();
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
