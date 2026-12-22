import { createHash, timingSafeEqual } from 'node:crypto';
import { WEB_LINK_NAME_MAX, type WebLinkInfo, type WebLinkRequest } from '@shared/webAccess';

/** 32 random bytes as base64url, the form remoteSession.ts makes. */
const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LINK_ID = /^[A-Za-z0-9-]{1,64}$/;

export type StoredWebLink = WebLinkInfo & { tokenHash: string };

export interface WebLinkStore {
  list(): StoredWebLink[];
  /** Adds the link, or replaces the one with its id. */
  save(link: StoredWebLink): Promise<void>;
}

const hash = (token: string) => createHash('sha256').update(token).digest();

/** The id of the link this bearer token belongs to. */
export function linkForToken(links: readonly StoredWebLink[], token: string): string | null {
  const candidate = hash(token);
  return links.find((link) => timingSafeEqual(candidate, Buffer.from(link.tokenHash, 'hex')))?.id ?? null;
}

/** Null when the body isn't a link request. */
export function parseLinkRequest(body: unknown): WebLinkRequest | null {
  const { id, name, token, code } = (body ?? {}) as Partial<Record<keyof WebLinkRequest, unknown>>;
  if (typeof id !== 'string' || !LINK_ID.test(id) || typeof token !== 'string' || !LINK_TOKEN.test(token) || typeof name !== 'string'
    || (code !== undefined && typeof code !== 'string')) return null;
  return { id, token, name: Array.from(name.trim()).slice(0, WEB_LINK_NAME_MAX).join('') || 'Spillway', code };
}

/** Registering a link's own credential again keeps its date. */
export function storedLink({ id, name, token }: WebLinkRequest, links: readonly StoredWebLink[]): StoredWebLink {
  const tokenHash = hash(token).toString('hex');
  const same = links.find((link) => link.id === id && link.tokenHash === tokenHash);
  return { id, name, linkedAt: same?.linkedAt ?? Date.now(), tokenHash };
}
