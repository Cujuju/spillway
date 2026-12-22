/** Linked Spillway instances this app can control through their web server. */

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

export interface RemoteInstancesState {
  /** null: this app's own instance. */
  activeId: string | null;
  instances: RemoteInstanceInfo[];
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

export interface RemoteTestResult {
  connection: RemoteConnection;
  message: string;
}

export const REMOTE_LABEL_MAX = 60;

/** Origin plus an optional path prefix (reverse proxy); no credentials, query or fragment. Throws a user-facing message. */
export function normalizeRemoteUrl(raw: string): string {
  const parsed = URL.parse(raw.trim());
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) throw new Error('Enter an http:// or https:// address');
  if (parsed.username || parsed.password) throw new Error('Leave the login out of the address; use the access token');
  if (parsed.search || parsed.hash) throw new Error('Remove the query or fragment from the address');
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/** Whether saving `draft` over the entry `saved` can make a new link, not just rename it. */
export function connectsAnew(draft: RemoteInstanceDraft, saved: Pick<RemoteInstanceInfo, 'url' | 'linked'> | undefined): boolean {
  return !saved?.linked || draft.token.trim() !== '' || normalizeRemoteUrl(draft.url) !== saved.url;
}

export function normalizeRemoteLabel(raw: string): string {
  const label = raw.trim();
  if (!label) throw new Error('Enter a name');
  if (label.length > REMOTE_LABEL_MAX) throw new Error(`Keep the name under ${REMOTE_LABEL_MAX} characters`);
  return label;
}
