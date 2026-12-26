/** How other machines and browsers reach a Spillway serving its web UI. */

/** `serve`: Tailscale Serve HTTPS. `tailnet`: the machine's Tailscale address, encrypted by WireGuard. `network`: its other addresses. `local`: loopback, this machine only. */
export type WebAddressKind = 'serve' | 'tailnet' | 'network' | 'local';

export interface WebAddress {
  kind: WebAddressKind;
  url: string;
  /** Network interface name; null for `serve`, `local` and a configured host. */
  interface: string | null;
  /** What its certificate must match (WEB_PIN); only the encrypted local network addresses have one. */
  pin?: string;
}

/** The encrypted local network listener: its port, and its certificate's pin. */
export interface WebLanEndpoint {
  port: number;
  pin: string;
}

/** 100.64.0.0/10, where Tailscale assigns IPv4 addresses. Some internet providers use it too. */
export const TAILSCALE_IPV4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
/** Tailscale's own IPv6 range, fd7a:115c:a1e0::/48. */
export const TAILSCALE_IPV6 = /^fd7a:115c:a1e0:/i;
const TAILSCALE_NAME = /\.ts\.net\.?$/i;
/** Whether a URL's host is a Tailscale address or full name. */
export const isTailscaleHost = (host: string): boolean =>
  /^[\d.]+$/.test(host) ? TAILSCALE_IPV4.test(host) : TAILSCALE_IPV6.test(host.replace(/^\[/, '')) || TAILSCALE_NAME.test(host);

/** SHA-256 of a certificate (DER). A linking Spillway checks it before it sends anything, as no authority vouches for a local address. */
export const WEB_PIN = /^[0-9a-f]{64}$/;
const WEB_LAN_ID_DIGITS = 16;
/** What a Spillway with this pin is called on the network (LanName in mobile/transport/lan.go). */
export const webLanId = (pin: string): string => `spillway-${pin.slice(0, WEB_LAN_ID_DIGITS)}`;

/** Another Spillway holding its own credential here, so rotating the access token never unlinks it. */
export interface WebLinkInfo {
  id: string;
  name: string;
  linkedAt: number;
}

export interface WebAccess {
  addresses: WebAddress[];
  /** Empty when withheld: headless gives it only to its own signed-in browsers, not to linked Spillways. */
  token: string;
  links: WebLinkInfo[];
  /** Why the server isn't running although it is turned on. */
  error: string | null;
  /** Why only the local network can't reach it. */
  lanError?: string | null;
}

/** Everything another Spillway needs to link to this one, once. */
export interface WebInvite {
  code: string;
  /** Best first; the linking Spillway uses the first it can reach. */
  urls: string[];
  /** Local network addresses, tried after `urls`. Kept apart so a version that can't check the pin never uses them. */
  pinned?: { urls: string[]; pin: string };
  /** The WebInstance id that must answer, since a local address can belong to another machine; null in a pasted link. */
  instance: string | null;
}

/** Which Spillway answered. `linksOthers`: it can hold links itself; false on headless before it could. */
export interface WebInstance {
  id: string;
  name: string;
  linksOthers: boolean;
  /** Its local network certificate, while it listens there: matches it to what discovery finds. */
  pin?: string;
}

export const WEB_LINK_NAME_MAX = 64;

/** A name anyone on the network may have made up, safe to show: one line, no control or direction characters. */
export function foundWebName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return Array.from(raw.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim()).slice(0, WEB_LINK_NAME_MAX).join('');
}

export const WEB_LINK_PATH = '/api/auth/link';
/** What a linking Spillway sends; it makes the credential, so a lost reply can be retried with the same id. */
export interface WebLinkRequest {
  id: string;
  name: string;
  token: string;
  /** A one-time sign-in code, in place of a bearer credential. */
  code?: string;
}

/** Linking with a code shown on the other computer (webPairing.ts). */
export const WEB_PAIR_PATH = '/api/pair/';
export const PAIRING_CODE_DIGITS = 8;
export const PAIRING_ATTEMPTS = 3;
export const PAIRING_TTL_MINUTES = 2;
export const PAIRING_TTL_MS = PAIRING_TTL_MINUTES * 60_000;
/** The digits of a typed code; null unless there are exactly enough. */
export const pairingDigits = (raw: string): string | null => {
  const digits = raw.replace(/[\s-]/g, '');
  return /^\d+$/.test(digits) && digits.length === PAIRING_CODE_DIGITS ? digits : null;
};
/** In two groups, so it is easier to copy by hand. */
export const pairingCodeText = (code: string): string => `${code.slice(0, PAIRING_CODE_DIGITS / 2)} ${code.slice(PAIRING_CODE_DIGITS / 2)}`;

/** Another computer asks to link, and this one shows the code. `name` is only a claim. */
export interface PairingRequest {
  name: string;
  code: string;
  expiresAt: number;
}

/** How long a sign-in link works: long enough to carry it from an SSH session to a browser. */
export const LOGIN_CODE_TTL_MINUTES = 10;

/** The code travels in the fragment, which browsers never send to servers, proxies or link previews. */
const LOGIN_FRAGMENT = '#login=';
const PIN_PARAMETER = '&pin=';

export const webLoginUrl = ({ url, pin }: Pick<WebAddress, 'url' | 'pin'>, code: string): string =>
  `${url}/${LOGIN_FRAGMENT}${code}${pin ? `${PIN_PARAMETER}${pin}` : ''}`;

export function webLoginCode(hash: string): string | null {
  return hash.startsWith(LOGIN_FRAGMENT) ? hash.slice(LOGIN_FRAGMENT.length).split(PIN_PARAMETER, 1)[0] || null : null;
}

/** Reads a sign-in link; null when `raw` isn't one. */
export function parseWebLoginUrl(raw: string): WebInvite | null {
  const parsed = URL.parse(raw.trim());
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.search) return null;
  const code = webLoginCode(parsed.hash);
  if (!code) return null;
  const urls = [`${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`];
  const pin = parsed.hash.split(PIN_PARAMETER)[1];
  if (pin === undefined) return { code, instance: null, urls };
  // A damaged pin never falls back to an unchecked connection.
  return WEB_PIN.test(pin) && parsed.protocol === 'https:' ? { code, instance: null, urls: [], pinned: { urls, pin } } : null;
}
