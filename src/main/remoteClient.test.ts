import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { UNENCRYPTED_ERROR } from '@shared/remoteInstances';
import { pinnedFetch } from './pinnedFetch';
import { encryptedOnly, followRemoteEvents, REMOTE_EVENTS_RETRY_MS, type RemoteEvents } from './remoteClient';
import { testCertificate } from './testCertificate';

const HEARTBEAT_MS = 50;
const SILENCE_MS = 500;
let server: Server | undefined;
let events: RemoteEvents | undefined;
afterEach(() => { events?.close(); server?.close(); server?.closeAllConnections(); server = undefined; });

/** An event stream whose heartbeats stop on `sleep`, as when its computer goes to sleep: the connection stays open. */
async function startEvents() {
  const { pin, ...identity } = testCertificate();
  let connections = 0;
  let asleep = false;
  const listening = createServer(identity, (_req, res) => {
    connections++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': connected\n\n');
    const heartbeat = setInterval(() => { if (!asleep) res.write(': heartbeat\n\n'); }, HEARTBEAT_MS);
    res.once('close', () => clearInterval(heartbeat));
  });
  server = listening;
  await new Promise<void>((resolve) => { listening.listen(0, '127.0.0.1', resolve); });
  return {
    target: { url: `https://127.0.0.1:${(listening.address() as AddressInfo).port}`, pin, token: 't' },
    connections: () => connections,
    sleep: () => { asleep = true; },
    wake: () => { asleep = false; },
  };
}

it('notices a silent connection and reconnects, but keeps a quiet one that still sends heartbeats', async () => {
  const remote = await startEvents();
  const states: [string, string | null][] = [];
  events = followRemoteEvents((url, init, pin) => pinnedFetch(url, init, pin!), () => remote.target, () => undefined, (connection, error) => states.push([connection, error]), SILENCE_MS);
  await vi.waitFor(() => expect(states.at(-1)).toEqual(['online', null]));
  await new Promise((resolve) => setTimeout(resolve, 2 * SILENCE_MS));
  expect(states).toEqual([['connecting', null], ['online', null]]);

  remote.sleep();
  await vi.waitFor(() => expect(states.at(-1)).toEqual(['offline', 'The remote instance stopped answering']), { timeout: 4 * SILENCE_MS });
  remote.wake();
  await vi.waitFor(() => expect(states.at(-1)).toEqual(['online', null]), { timeout: 2 * REMOTE_EVENTS_RETRY_MS });
  expect(remote.connections()).toBe(2);
});

it('sends nothing to an unencrypted address outside Tailscale', async () => {
  const send = vi.fn(async () => new Response());
  await expect(encryptedOnly(send)('http://192.168.1.5:47331/api/auth/status')).rejects.toThrow(UNENCRYPTED_ERROR);
  expect(send).not.toHaveBeenCalled();
  await encryptedOnly(send)('http://100.64.0.2:47331/api/auth/status');
  expect(send).toHaveBeenCalledOnce();
});
