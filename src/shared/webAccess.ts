/** How other machines and browsers reach a Spillway serving its web UI (headless). */

/** `serve`: Tailscale Serve HTTPS. `network`: one of the machine's own addresses. `local`: loopback, this machine only. */
export type WebAddressKind = 'serve' | 'network' | 'local';

export interface WebAddress {
  kind: WebAddressKind;
  url: string;
  /** Network interface name; null unless `kind` is `network`. */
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
}

export const WEB_LINK_NAME_MAX = 64;
export const WEB_LINK_PATH = '/api/auth/link';
/** What a linking Spillway sends; it makes the credential, so a lost reply can be retried with the same id. */
export interface WebLinkRequest {
  id: string;
  name: string;
  token: string;
}

/** The code travels in the fragment, which browsers never send to servers, proxies or link previews. */
const LOGIN_FRAGMENT = '#login=';

export const webLoginUrl = (address: string, code: string): string => `${address}/${LOGIN_FRAGMENT}${code}`;

export function webLoginCode(hash: string): string | null {
  return hash.startsWith(LOGIN_FRAGMENT) ? hash.slice(LOGIN_FRAGMENT.length) || null : null;
}
