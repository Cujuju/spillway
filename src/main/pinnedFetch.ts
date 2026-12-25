import { createHash } from 'node:crypto';
import { Agent, request, type RequestOptions } from 'node:https';
import type { Socket } from 'node:net';
import { Readable, type Duplex } from 'node:stream';
import { connect, type TLSSocket } from 'node:tls';
import { WEB_PIN } from '@shared/webAccess';

/** Connecting and the TLS handshake finish well within this on a local network. */
const CONNECT_TIMEOUT_MS = 10_000;
const HTTPS_PORT = 443;
/** Below the 5 s after which a Node server closes an idle connection, so one is rarely reused as it closes. */
const IDLE_MS = 4_000;
const BODILESS_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);
export const PIN_ERROR = 'A different Spillway answers at that address. Link again with a new sign-in link';

interface PinnedOptions extends RequestOptions { pin: string }

/** Connects, and hands the socket over only once the certificate matches: until then nothing is sent, credentials included. */
function connectPinned({ host, port, pin, signal }: PinnedOptions): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    // The pin replaces the certificate authority check; TLS 1.3 still proves the other end holds the certificate's key.
    const socket = connect({ host: host!, port: Number(port) || HTTPS_PORT, rejectUnauthorized: false, minVersion: 'TLSv1.3' });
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
      if (!raw || createHash('sha256').update(raw).digest('hex') !== pin) return fail(new Error(PIN_ERROR));
      settle();
      resolve(socket);
    });
  });
}

/** Keeps connections briefly for the next request to the same address and pin. */
class PinnedAgent extends Agent {
  private idleSince = new WeakMap<object, number>();

  constructor() { super({ keepAlive: true, timeout: IDLE_MS }); }

  override getName(options?: RequestOptions): string {
    const { host, port, pin } = options as PinnedOptions;
    return `${pin} ${host} ${port}`;
  }

  override createConnection(options: RequestOptions, connected?: (err: Error | null, socket: Duplex) => void): undefined {
    connectPinned(options as PinnedOptions).then((socket) => connected!(null, socket), (err: Error) => connected!(err, undefined!));
  }

  keepSocketAlive(socket: Socket): boolean {
    this.idleSince.set(socket, Date.now());
    // @ts-expect-error Node documents this method for overriding, but its types omit it.
    return super.keepSocketAlive(socket) as boolean;
  }

  addRequest(req: object, options: PinnedOptions): void {
    // Timers stand still while this computer sleeps, and the connections it wakes up with are dead.
    for (const socket of this.freeSockets[this.getName(options)] ?? []) {
      if (Date.now() - this.idleSince.get(socket)! > IDLE_MS) socket.destroy();
    }
    // @ts-expect-error The types omit it too.
    super.addRequest(req, options);
  }
}
const agent = new PinnedAgent();

/** `fetch` for a Spillway on the local network, identified by its certificate's SHA-256 (`pin`). Follows no redirects. */
export async function pinnedFetch(rawUrl: string, init: RequestInit | undefined, pin: string): Promise<Response> {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' || !WEB_PIN.test(pin)) throw new Error('Invalid local network address');
  if (init?.body != null && typeof init.body !== 'string') throw new TypeError('Only text can be sent');
  const signal = init?.signal ?? undefined;
  signal?.throwIfAborted();
  const options: PinnedOptions = { method: init?.method ?? 'GET', headers: Object.fromEntries(new Headers(init?.headers)), signal, agent, pin };
  return new Promise((resolve, reject) => {
    const req = request(url, options);
    // Never sent again, even when a kept connection turns out closed: the other computer may have acted on it.
    req.on('error', (err) => reject(signal?.aborted ? signal.reason : err));
    req.once('response', (res) => {
      const status = res.statusCode!;
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) for (const item of [value ?? []].flat()) headers.append(name, item);
      if (BODILESS_STATUSES.has(status)) res.resume();
      const body = BODILESS_STATUSES.has(status) ? null : Readable.toWeb(res) as ConstructorParameters<typeof Response>[0];
      resolve(new Response(body, { status, headers }));
    });
    req.end(init?.body ?? undefined);
  });
}
