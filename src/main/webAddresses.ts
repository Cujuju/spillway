import { networkInterfaces } from 'node:os';
import type { WebAddress } from '@shared/webAccess';
import { servedTailscaleOrigin } from './mobileTailscale';

const WILDCARD_HOSTS: ReadonlySet<string> = new Set(['0.0.0.0', '::']);
const isLoopback = (host: string) => host === 'localhost' || host === '::1' || host.startsWith('127.');
const httpUrl = (host: string, port: number) => `http://${host.includes(':') ? `[${host}]` : host}:${port}`;

export interface WebEndpoint { host: string; port: number }

/** Addresses the server answers on for its listening host, before any Tailscale Serve proxy. */
export function listenAddresses({ host, port }: WebEndpoint, interfaces = networkInterfaces()): WebAddress[] {
  if (isLoopback(host)) return [{ kind: 'local', url: httpUrl(host, port), interface: null }];
  if (!WILDCARD_HOSTS.has(host)) return [{ kind: 'network', url: httpUrl(host, port), interface: null }];
  return Object.entries(interfaces).flatMap(([name, entries = []]) => entries
    .filter((entry) => entry.family === 'IPv4' && !entry.internal)
    .map((entry): WebAddress => ({ kind: 'network', url: httpUrl(entry.address, port), interface: name })));
}

/** Every address that reaches the server, best first. The loopback one is listed only when nothing else is. */
export async function webAddresses(endpoint: WebEndpoint): Promise<WebAddress[]> {
  const direct = listenAddresses(endpoint);
  const served = await servedTailscaleOrigin(httpUrl(WILDCARD_HOSTS.has(endpoint.host) ? '127.0.0.1' : endpoint.host, endpoint.port));
  if (!served) return direct;
  return [{ kind: 'serve', url: served, interface: null }, ...direct.filter((address) => address.kind !== 'local')];
}
