/** How other machines and browsers reach a Spillway serving its web UI. */

/** `serve`: Tailscale Serve HTTPS. `tailnet`: the machine's Tailscale address, encrypted by WireGuard. `network`: its other addresses. `local`: loopback, this machine only. */
export type WebAddressKind = 'serve' | 'tailnet' | 'network' | 'local';

export interface WebAddress {
  kind: WebAddressKind;
  url: string;
  /** Network interface name; null for `serve`, `local` and a configured host. */
  interface: string | null;
}

/** Another Spillway holding its own credential here, so rotating the access token never unlinks it. */
export interface WebLinkInfo {
  id: string;
  name: string;
  linkedAt: number;
}

export interface WebAccess {
  addresses: WebAddress[];
  token: string;
  links: WebLinkInfo[];
  /** Why the server isn't running although it is turned on. */
  error: string | null;
}

/** Everything another Spillway needs to link to this one, once. */
export interface WebInvite {
  code: string;
  /** Best first; the linking Spillway uses the first it can reach. */
  urls: string[];
  /** The WebInstance id that must answer, since a local address can belong to another machine; null in a pasted link. */
  instance: string | null;
}

/** Which Spillway answered. `linksOthers`: it can hold links itself (the desktop app). */
export interface WebInstance {
  id: string;
  name: string;
  linksOthers: boolean;
}

export const WEB_LINK_NAME_MAX = 64;
export const WEB_LINK_PATH = '/api/auth/link';
/** What a linking Spillway sends; it makes the credential, so a lost reply can be retried with the same id. */
export interface WebLinkRequest {
  id: string;
  name: string;
  token: string;
  /** A one-time sign-in code, in place of a bearer credential. */
  code?: string;
}

/** How long a sign-in link works: long enough to carry it from an SSH session to a browser. */
export const LOGIN_CODE_TTL_MINUTES = 10;

/** The code travels in the fragment, which browsers never send to servers, proxies or link previews. */
const LOGIN_FRAGMENT = '#login=';

export const webLoginUrl = (address: string, code: string): string => `${address}/${LOGIN_FRAGMENT}${code}`;

export function webLoginCode(hash: string): string | null {
  return hash.startsWith(LOGIN_FRAGMENT) ? hash.slice(LOGIN_FRAGMENT.length) || null : null;
}

/** Reads a sign-in link; null when `raw` isn't one. */
export function parseWebLoginUrl(raw: string): WebInvite | null {
  const parsed = URL.parse(raw.trim());
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.search) return null;
  const code = webLoginCode(parsed.hash);
  if (!code) return null;
  return { code, instance: null, urls: [`${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`] };
}
