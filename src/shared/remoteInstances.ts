/** Linked Spillway instances this app can control through their web server. */
import { isTailscaleHost, WEB_PIN, type PairingRequest, type WebAddress } from './webAccess';

/** `unknown`: not checked yet. `connecting`: the active instance's event stream is (re)opening. */
export type RemoteConnection = 'unknown' | 'connecting' | 'online' | 'offline' | 'unauthorized';

/** What the renderer sees. The access token never leaves the main process. */
export interface RemoteInstanceInfo {
  id: string;
  label: string;
  url: string;
  linked: boolean;
  connection: RemoteConnection;
  error: string | null;
}

/** A Spillway found on the local network. Its name and address are only claims until it is linked. */
export interface NearbySpillway {
  /** webLanId of its certificate. */
  id: string;
  name: string;
  address: string;
  /** Label of the instance it matches; null when it isn't linked. */
  linkedAs: string | null;
  /** The address it was linked at, where a browser can tell it is really that computer; null when there is none. */
  trustedUrl: string | null;
}

export interface RemoteInstancesState {
  /** null: this app's own instance. */
  activeId: string | null;
  instances: RemoteInstanceInfo[];
  /** Empty while discovery is off. */
  nearby: NearbySpillway[];
  /** Why discovery doesn't fully work although it is on. */
  nearbyError: string | null;
  /** A code to show, for a computer asking to link to this one. */
  pairing: PairingRequest | null;
}

/** `id` null adds; an empty `token` on an existing instance keeps its saved token. */
export interface RemoteInstanceDraft {
  id: string | null;
  label: string;
  url: string;
  token: string;
}

/** `problems`: machines that couldn't be linked to each other, one line each. */
export interface RemoteLinkResult {
  label: string;
  problems: string[];
}

/** `saved`: only its name changed. `unlinked`: it links when it next answers. `problems`: as in RemoteLinkResult, after a new link. */
export interface RemoteSaveResult {
  id: string;
  outcome: 'linked' | 'saved' | 'unlinked';
  problems: string[];
}

export interface RemoteTestResult {
  connection: RemoteConnection;
  message: string;
}

export const REMOTE_LABEL_MAX = 60;

const PIN_FRAGMENT = '#pin=';
/** An address to copy where no sign-in link is used; parseRemoteAddress reads it. */
export const remoteAddressText = ({ url, pin }: Pick<WebAddress, 'url' | 'pin'>): string => (pin ? `${url}/${PIN_FRAGMENT}${pin}` : url);

/** An address, with the pin its certificate must match when it has one. Throws a user-facing message. */
export function parseRemoteAddress(raw: string): { url: string; pin?: string } {
  const [address = '', pin] = raw.trim().split(PIN_FRAGMENT);
  if (pin === undefined) return { url: normalizeRemoteUrl(address) };
  if (!WEB_PIN.test(pin) || !/^https:/i.test(address)) throw new Error('Copy the whole address, including everything after #pin=');
  return { url: normalizeRemoteUrl(address), pin };
}

export const UNENCRYPTED_ERROR = 'That address isn’t encrypted. Spillway uses http:// only over Tailscale. Link again with a new sign-in link';
const LOOPBACK_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/** Whether what is sent to `url` can't be read on the way: HTTPS, Tailscale's WireGuard, or never leaving this machine (an SSH tunnel). */
export function isEncryptedUrl(url: string): boolean {
  const parsed = URL.parse(url);
  if (parsed?.protocol === 'https:') return true;
  return parsed?.protocol === 'http:' && (LOOPBACK_HOST.test(parsed.hostname) || isTailscaleHost(parsed.hostname));
}

/** Origin plus an optional path prefix (reverse proxy); no credentials, query or fragment. Throws a user-facing message. */
export function normalizeRemoteUrl(raw: string): string {
  const parsed = URL.parse(raw.trim());
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) throw new Error('Enter an http:// or https:// address');
  if (parsed.username || parsed.password) throw new Error('Leave the login out of the address; use the access token');
  if (parsed.search || parsed.hash) throw new Error('Remove the query or fragment from the address');
  if (!isEncryptedUrl(parsed.href)) throw new Error(UNENCRYPTED_ERROR);
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function normalizeRemoteLabel(raw: string): string {
  const label = raw.trim();
  if (!label) throw new Error('Enter a name');
  if (label.length > REMOTE_LABEL_MAX) throw new Error(`Keep the name under ${REMOTE_LABEL_MAX} characters`);
  return label;
}
