/** Linked Spillway instances this app can control through their web server. */
import { WEB_PIN, type WebAddress } from './webAccess';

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
}

export interface RemoteInstancesState {
  /** null: this app's own instance. */
  activeId: string | null;
  instances: RemoteInstanceInfo[];
  /** Empty while discovery is off. */
  nearby: NearbySpillway[];
  /** Why discovery doesn't fully work although it is on. */
  nearbyError: string | null;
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
  const url = normalizeRemoteUrl(address);
  if (pin === undefined) return { url };
  if (!WEB_PIN.test(pin) || !url.startsWith('https:')) throw new Error('Copy the whole address, including everything after #pin=');
  return { url, pin };
}

/** Origin plus an optional path prefix (reverse proxy); no credentials, query or fragment. Throws a user-facing message. */
export function normalizeRemoteUrl(raw: string): string {
  const parsed = URL.parse(raw.trim());
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) throw new Error('Enter an http:// or https:// address');
  if (parsed.username || parsed.password) throw new Error('Leave the login out of the address; use the access token');
  if (parsed.search || parsed.hash) throw new Error('Remove the query or fragment from the address');
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function normalizeRemoteLabel(raw: string): string {
  const label = raw.trim();
  if (!label) throw new Error('Enter a name');
  if (label.length > REMOTE_LABEL_MAX) throw new Error(`Keep the name under ${REMOTE_LABEL_MAX} characters`);
  return label;
}
