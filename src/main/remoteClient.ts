import { isEncryptedUrl, UNENCRYPTED_ERROR, type RemoteConnection, type RemoteTestResult } from '@shared/remoteInstances';
import { WEB_LINK_PATH, type WebInstance, type WebLinkRequest } from '@shared/webAccess';
import { SseParser } from './sse';
import { SSE_HEARTBEAT_MS } from './webServer';

export interface RemoteAddress {
  url: string;
  /** What its certificate must match, for a local network address. */
  pin?: string;
}

/** Where one linked instance's web server listens, and the bearer credential it accepts. */
export interface RemoteTarget extends RemoteAddress {
  token: string;
}

/** `instance` is missing from older versions; without a valid credential it holds only the id. */
export interface RemoteProbe extends RemoteTestResult {
  instance?: Partial<WebInstance>;
}

/** With `pin`, it must send nothing until the certificate matches (pinnedFetch.ts). */
export type RemoteFetch = (url: string, init?: RequestInit, pin?: string) => Promise<Response>;

/** Refuses to send anything unencrypted, whatever address was saved or received. */
export const encryptedOnly = (fetch: RemoteFetch): RemoteFetch => (url, init, pin) =>
  (isEncryptedUrl(url) ? fetch(url, init, pin) : Promise.reject(new Error(UNENCRYPTED_ERROR)));

/** A probe answers within this, or the instance counts as offline; tailnet round trips are well under it. */
export const REMOTE_PROBE_TIMEOUT_MS = 5_000;
/** EventSource's default reconnection time (HTML spec), so remote events recover like the web UI's. */
export const REMOTE_EVENTS_RETRY_MS = 3_000;
/** A computer that sleeps or leaves the network closes nothing, so missing heartbeats are the only sign. */
const REMOTE_EVENTS_SILENCE_MS = 2 * SSE_HEARTBEAT_MS + REMOTE_PROBE_TIMEOUT_MS;

const headers = (target: RemoteTarget, json = false): Record<string, string> => ({
  authorization: `Bearer ${target.token}`,
  ...(json ? { 'content-type': 'application/json' } : {}),
});

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Calls one RPC method on the remote web server; rejects with the remote's own error message. */
export async function remoteRpc(fetch: RemoteFetch, target: RemoteTarget, method: string, args: unknown[]): Promise<unknown> {
  // JSON turns a trailing undefined into null; dropping it keeps optional parameters optional (webApi.ts does the same).
  const sent = [...args];
  while (sent.length > 0 && sent.at(-1) === undefined) sent.pop();
  const res = await fetch(`${target.url}/api/rpc/${encodeURIComponent(method)}`, {
    method: 'POST', headers: headers(target, true), body: JSON.stringify({ args: sent }),
  }, target.pin);
  const body = await res.json().catch(() => null) as { result?: unknown; error?: { message?: string } } | null;
  if (res.status === 401) throw new Error('The remote instance rejected the access token');
  if (!res.ok) throw new Error(body?.error?.message ?? `Remote ${method} failed (${res.status})`);
  return body?.result;
}

/** Checks the address and token without changing anything on the remote. */
export async function probeRemote(fetch: RemoteFetch, target: RemoteTarget): Promise<RemoteProbe> {
  try {
    const res = await fetch(`${target.url}/api/auth/status`, { headers: headers(target), signal: AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS) }, target.pin);
    const body = await res.json().catch(() => null) as { authenticated?: unknown; platform?: unknown; instance?: Partial<WebInstance> } | null;
    if (!res.ok || typeof body?.authenticated !== 'boolean') {
      return { connection: 'offline', message: `Not a Spillway web server (HTTP ${res.status})` };
    }
    const { instance } = body;
    if (!body.authenticated) return { connection: 'unauthorized', message: 'The access token was rejected', instance };
    return { connection: 'online', message: typeof body.platform === 'string' ? `Connected (${body.platform})` : 'Connected', instance };
  } catch (err) {
    return { connection: 'offline', message: errorText(err) };
  }
}

/** Registers this app's own credential there. False when that Spillway is too old to keep one. */
export async function claimRemoteLink(fetch: RemoteFetch, target: RemoteTarget, request: WebLinkRequest): Promise<boolean> {
  const post = (bearer: RemoteTarget) => fetch(`${target.url}${WEB_LINK_PATH}`, {
    method: 'POST', headers: headers(bearer, true), body: JSON.stringify(request), signal: AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS),
  }, bearer.pin);
  let res = await post(target);
  if (res.status === 401) res = await post({ ...target, token: request.token });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`Linking failed (HTTP ${res.status})`);
  const body = await res.json().catch(() => null) as { linked?: unknown } | null;
  if (body?.linked !== true) throw new Error(`Invalid link response (HTTP ${res.status})`);
  return true;
}

export type LinkOutcome = { result: 'linked' } | { result: 'refused'; reason: string } | { result: 'unknown' };

/** Spends a one-time code to register this app's own credential. Unless that Spillway itself answered, it may or may not be registered. */
export async function linkWithCode(fetch: RemoteFetch, { url, pin }: RemoteAddress, request: WebLinkRequest): Promise<LinkOutcome> {
  const res = await fetch(`${url}${WEB_LINK_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request), signal: AbortSignal.timeout(REMOTE_PROBE_TIMEOUT_MS),
  }, pin).catch(() => null);
  if (!res) return { result: 'unknown' };
  const body = await res.json().catch(() => null) as { linked?: unknown; error?: { message?: string } } | null;
  if (res.ok && body?.linked === true) return { result: 'linked' };
  const reason = body?.error?.message;
  return reason && res.status >= 400 && res.status < 500 ? { result: 'refused', reason } : { result: 'unknown' };
}

export interface RemoteEvents {
  close(): void;
}

/** Follows the remote's event stream until closed, reconnecting after drops with the target's current credential. Frames are `{ channel, payload }` (webServer.ts). */
export function followRemoteEvents(
  fetch: RemoteFetch,
  currentTarget: () => RemoteTarget,
  onEvent: (channel: string, payload: unknown) => void,
  onState: (connection: RemoteConnection, error: string | null) => void,
  silenceMs = REMOTE_EVENTS_SILENCE_MS,
): RemoteEvents {
  const abort = new AbortController();
  let retry: ReturnType<typeof setTimeout> | undefined;

  const connect = async () => {
    onState('connecting', null);
    const silent = new AbortController();
    const silence = setTimeout(() => silent.abort(new Error('The remote instance stopped answering')), silenceMs);
    try {
      const target = currentTarget();
      const res = await fetch(`${target.url}/api/events`, { headers: headers(target), signal: AbortSignal.any([abort.signal, silent.signal]) }, target.pin);
      if (abort.signal.aborted) return;
      if (res.status === 401) return onState('unauthorized', 'The access token was rejected');
      if (!res.ok || !res.body) throw new Error(`Event stream failed (HTTP ${res.status})`);
      onState('online', null);
      const parser = new SseParser();
      const decoder = new TextDecoder();
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        if (abort.signal.aborted) return;
        silence.refresh();
        for (const message of parser.push(decoder.decode(chunk, { stream: true }))) {
          let frame: { channel?: unknown; payload?: unknown };
          try { frame = JSON.parse(message.data) as typeof frame; } catch { continue; }
          if (typeof frame.channel === 'string') onEvent(frame.channel, frame.payload);
        }
      }
      throw new Error('The remote instance closed its event stream');
    } catch (err) {
      if (abort.signal.aborted) return;
      onState('offline', errorText(silent.signal.aborted ? silent.signal.reason : err));
    } finally { clearTimeout(silence); }
    if (!abort.signal.aborted) retry = setTimeout(() => void connect(), REMOTE_EVENTS_RETRY_MS);
  };
  void connect();

  return {
    close() {
      abort.abort();
      clearTimeout(retry);
    },
  };
}
