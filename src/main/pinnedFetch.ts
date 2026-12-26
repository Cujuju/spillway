import { createHash } from 'node:crypto';
import { request } from 'node:https';
import { pipeline, Readable } from 'node:stream';
import { connect, type TLSSocket } from 'node:tls';
import { createGunzip } from 'node:zlib';
import { WEB_PIN, webLanId } from '@shared/webAccess';

/** Connecting and the TLS handshake finish well within this on a local network. */
const CONNECT_TIMEOUT_MS = 10_000;
const HTTPS_PORT = 443;
const BODILESS_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);
export const PIN_ERROR = 'A different Spillway answers at that address. Link again with a new sign-in link';

/** Connects, and hands the socket over only once `accepts` takes the certificate's SHA-256: until then nothing is sent, credentials included. */
function connectChecked(url: URL, accepts: (pin: string) => boolean, signal: AbortSignal | null | undefined): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    // The pin replaces the certificate authority check; TLS 1.3 still proves the other end holds the certificate's key.
    const socket = connect({ host: url.hostname, port: Number(url.port) || HTTPS_PORT, rejectUnauthorized: false, minVersion: 'TLSv1.3' });
    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.off('error', fail);
    };
    const fail = (error: Error) => {
      settle();
      // Destroying it can still emit an error, which nobody else listens for.
      socket.on('error', () => undefined);
      socket.destroy();
      reject(error);
    };
    const onAbort = () => fail(signal!.reason instanceof Error ? signal!.reason : new Error('Aborted'));
    const timer = setTimeout(() => fail(new Error('Connecting timed out')), CONNECT_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort);
    socket.on('error', fail);
    socket.once('secureConnect', () => {
      const { raw } = socket.getPeerCertificate();
      if (!raw || !accepts(createHash('sha256').update(raw).digest('hex'))) return fail(new Error(PIN_ERROR));
      settle();
      resolve(socket);
    });
  });
}

/** The pin of whichever Spillway answers at `rawUrl`, if discovery named that certificate `id`. It proves nothing about who that is. */
export async function readPin(rawUrl: string, id: string, signal?: AbortSignal): Promise<string> {
  let pin = '';
  const socket = await connectChecked(new URL(rawUrl), (found) => { pin = found; return webLanId(found) === id; }, signal);
  socket.on('error', () => undefined);
  socket.destroy();
  return pin;
}

/** `fetch` for a Spillway on the local network, identified by its certificate's SHA-256 (`pin`). Follows no redirects. */
export async function pinnedFetch(rawUrl: string, init: RequestInit | undefined, pin: string): Promise<Response> {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' || !WEB_PIN.test(pin)) throw new Error('Invalid local network address');
  if (init?.body != null && typeof init.body !== 'string') throw new TypeError('Only text can be sent');
  const signal = init?.signal;
  const socket = await connectChecked(url, (found) => found === pin, signal);
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: init?.method ?? 'GET',
      headers: { 'accept-encoding': 'gzip', ...Object.fromEntries(new Headers(init?.headers)) },
      signal: signal ?? undefined,
      createConnection: () => socket,
    });
    req.on('error', reject);
    req.once('response', (res) => {
      const status = res.statusCode!;
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) for (const item of [value ?? []].flat()) headers.append(name, item);
      if (BODILESS_STATUSES.has(status)) res.resume();
      const gzipped = !BODILESS_STATUSES.has(status) && init?.method !== 'HEAD' && headers.get('content-encoding')?.toLowerCase() === 'gzip';
      // They describe the compressed bytes, and `fetch` callers get the decoded ones.
      if (gzipped) for (const name of ['content-encoding', 'content-length']) headers.delete(name);
      const decoded = gzipped ? pipeline(res, createGunzip(), () => undefined) : res;
      const body = BODILESS_STATUSES.has(status) ? null : Readable.toWeb(decoded) as ConstructorParameters<typeof Response>[0];
      resolve(new Response(body, { status, headers }));
    });
    req.end(init?.body ?? undefined);
  });
}
