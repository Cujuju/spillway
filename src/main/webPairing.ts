import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js';
import {
  foundWebName, PAIRING_ATTEMPTS, PAIRING_CODE_DIGITS, PAIRING_TTL_MS, WEB_PAIR_PATH, type PairingRequest, type WebInvite,
} from '@shared/webAccess';
import type { RemoteFetch } from './remoteClient';

/*
 * Never send the code or its hash, which offline guessing would break.
 * CPace over ristretto255 proves it, bound to the certificate each side sees.
 */
const DOMAIN = 'spillway-pairing-v1';
const SESSION_BYTES = 16;
const WIDE_SCALAR_BYTES = 48;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REPLY_BYTES = 16_384;
const PROOF = /^[0-9a-f]{64}$/;
const SESSION = /^[0-9a-f]{32}$/;
/** New codes per window. The daily limit keeps patient guessing hopeless; a completed link starts both over. */
export const PAIRING_MAX_REQUESTS = 5;
export const PAIRING_WINDOW_MS = 10 * 60_000;
export const PAIRING_MAX_DAILY = 20;
const DAY_MS = 24 * 60 * 60_000;

const { Point } = ristretto255;
type Role = 'asker' | 'shower';

/** Quoted and escaped, so no two lists of parts read the same. */
const transcript = (...parts: string[]): string => JSON.stringify(parts);

export interface KeyShare { share: string; finish(theirs: string): Buffer }

/** One side's half of the exchange. `finish` throws on a share that isn't a usable point. */
export function keyShare(role: Role, code: string, session: string, pin: string): KeyShare {
  const generator = ristretto255_hasher.hashToCurve(Buffer.from(transcript(DOMAIN, code, session, pin)), { DST: `${DOMAIN}-generator` });
  const secret = BigInt(`0x${randomBytes(WIDE_SCALAR_BYTES).toString('hex')}`) % (Point.Fn.ORDER - 1n) + 1n;
  const share = generator.multiply(secret).toHex();
  return {
    share,
    finish(theirs) {
      const point = Point.fromHex(theirs);
      if (point.is0()) throw new Error('Invalid key share');
      const shares = role === 'asker' ? [share, theirs] : [theirs, share];
      return createHmac('sha512', Buffer.from(point.multiply(secret).toBytes())).update(transcript(DOMAIN, session, pin, ...shares)).digest();
    },
  };
}

const proof = (key: Buffer, role: Role, message = ''): string => createHmac('sha256', key).update(transcript(role, message)).digest('hex');
const matches = (given: unknown, expected: string, form: RegExp): boolean =>
  typeof given === 'string' && form.test(given) && timingSafeEqual(Buffer.from(given), Buffer.from(expected));

export interface PairingReply { status: number; body: unknown }
const refuse = (status: number, left?: number): PairingReply => ({ status, body: { left } });
const HTTP = { ok: 200, bad: 400, wrongCode: 403, notFound: 404, noSuchMethod: 405, busy: 409, gone: 410, tooMany: 429 };

export interface PairingHostOptions {
  /** This Spillway's local network certificate; null while it doesn't listen there. */
  pin(): string | null;
  /** A one-time invite whose code can only link. */
  invite(): Promise<WebInvite | null>;
  /** Shows the code, or takes it away. */
  show(request: PairingRequest | null): void;
}

/** The side that shows the code. One request at a time. */
export function createPairingHost(options: PairingHostOptions) {
  let open: { session: string; code: string; pin: string; attempts: number; key: Buffer | null; timer: NodeJS.Timeout } | null = null;
  let requests: number[] = [];

  /** A failure to show it must not keep the slot taken, or end the process from the timer. */
  const show = (request: PairingRequest | null) => {
    try { options.show(request); } catch (error) { console.error('[pairing] could not update the code on show:', error); }
  };
  const end = () => {
    if (!open) return;
    clearTimeout(open.timer);
    open = null;
    show(null);
  };

  function start(body: Record<string, unknown>): PairingReply {
    const pin = options.pin();
    if (!pin) return refuse(HTTP.notFound);
    if (open) return refuse(HTTP.busy);
    const now = Date.now();
    requests = requests.filter((at) => now - at < DAY_MS);
    const recent = requests.filter((at) => now - at < PAIRING_WINDOW_MS);
    if (recent.length >= PAIRING_MAX_REQUESTS || requests.length >= PAIRING_MAX_DAILY) return refuse(HTTP.tooMany);
    requests.push(now);
    const session = randomBytes(SESSION_BYTES).toString('hex');
    const code = String(randomInt(10 ** PAIRING_CODE_DIGITS)).padStart(PAIRING_CODE_DIGITS, '0');
    const timer = setTimeout(end, PAIRING_TTL_MS);
    timer.unref();
    open = { session, code, pin, attempts: 0, key: null, timer };
    show({ name: foundWebName(body.name) || 'Another computer', code, expiresAt: now + PAIRING_TTL_MS });
    return { status: HTTP.ok, body: { session } };
  }

  /** Counts as a guess from here on: an abandoned one could otherwise be repeated without limit. */
  function exchange(body: Record<string, unknown>): PairingReply {
    const current = open!;
    if (current.attempts >= PAIRING_ATTEMPTS) { end(); return refuse(HTTP.wrongCode, 0); }
    current.attempts++;
    const mine = keyShare('shower', current.code, current.session, current.pin);
    try { current.key = mine.finish(String(body.share)); }
    catch { current.key = null; return refuse(HTTP.bad); }
    return { status: HTTP.ok, body: { share: mine.share } };
  }

  async function confirm(body: Record<string, unknown>): Promise<PairingReply> {
    const { key, attempts } = open!;
    // One proof per exchange.
    open!.key = null;
    if (!key || !matches(body.proof, proof(key, 'asker'), PROOF)) {
      const left = PAIRING_ATTEMPTS - attempts;
      if (left <= 0) end();
      return refuse(HTTP.wrongCode, left);
    }
    end();
    requests = [];
    const invite = JSON.stringify(await options.invite());
    return { status: HTTP.ok, body: { invite, proof: proof(key, 'shower', invite) } };
  }

  return {
    /** Answers one request below WEB_PAIR_PATH. Only call it for requests over the pinned local network listener. */
    async answer(step: string, raw: unknown): Promise<PairingReply> {
      const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
      if (step === 'start') return start(body);
      if (!open || !matches(body.session, open.session, SESSION)) return refuse(HTTP.gone);
      if (step === 'exchange') return exchange(body);
      if (step === 'confirm') return confirm(body);
      if (step === 'cancel') { end(); return { status: HTTP.ok, body: {} }; }
      return refuse(HTTP.notFound);
    },
    /** Dismissed here, or no longer listening. */
    end,
  };
}

export type PairingHost = ReturnType<typeof createPairingHost>;

export interface PairingTarget { url: string; pin: string }

/** Local wording: the other computer isn't verified yet, so what it says is never shown. */
function failure(status: number, left: unknown): string {
  // Versions without codes refuse the POST.
  if (status === HTTP.notFound || status === HTTP.noSuchMethod) return 'That Spillway is too old to link with a code. Update it, or use a sign-in link';
  if (status === HTTP.busy) return 'That computer is already showing a code for another request. Try again in a moment';
  if (status === HTTP.tooMany) return 'Too many codes were requested there. Try again later, or use a sign-in link';
  if (status === HTTP.gone) return 'That code expired or was dismissed. Select New code';
  if (status !== HTTP.wrongCode) return `That Spillway answered with an error (${status})`;
  if (left !== 1 && left !== 2) return 'Too many wrong codes. Select New code';
  return `That code is wrong. ${left === 1 ? '1 try' : `${left} tries`} left`;
}

/** Reads a small JSON object; null for anything else. */
async function readReply(res: Response): Promise<Record<string, unknown> | null> {
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body ?? []) {
    text += decoder.decode(chunk as Uint8Array, { stream: true });
    if (text.length > MAX_REPLY_BYTES) return null;
  }
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' ? value as Record<string, unknown> | null : null;
  } catch { return null; }
}

async function post(fetch: RemoteFetch, { url, pin }: PairingTarget, step: string, body: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const res = await fetch(`${url}${WEB_PAIR_PATH}${step}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }, pin);
  const reply = await readReply(res);
  if (!res.ok || !reply) throw new Error(failure(res.status, reply?.left));
  return reply;
}

/** Asks the other computer to show a code; returns the session. */
export async function askForCode(fetch: RemoteFetch, target: PairingTarget, name: string, signal?: AbortSignal): Promise<string> {
  const { session } = await post(fetch, target, 'start', { name }, signal);
  if (typeof session !== 'string') throw new Error('That Spillway sent an unexpected answer');
  return session;
}

/** Proves the typed code, and returns the invite only if the other computer proves it too. */
export async function redeemCode(fetch: RemoteFetch, target: PairingTarget, session: string, code: string, signal?: AbortSignal): Promise<WebInvite> {
  const mine = keyShare('asker', code, session, target.pin);
  const { share } = await post(fetch, target, 'exchange', { session, share: mine.share }, signal);
  const key = mine.finish(String(share));
  const { invite, proof: theirs } = await post(fetch, target, 'confirm', { session, proof: proof(key, 'asker') }, signal);
  if (typeof invite !== 'string' || !matches(theirs, proof(key, 'shower', invite), PROOF)) throw new Error("That computer couldn't prove it showed this code. Nothing was linked");
  const parsed = JSON.parse(invite) as WebInvite | null;
  if (!parsed) throw new Error('That Spillway stopped accepting links. Try again');
  return parsed;
}

export const cancelCode = (fetch: RemoteFetch, target: PairingTarget, session: string): Promise<unknown> => post(fetch, target, 'cancel', { session });
