import type { Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { WebAddress } from '@shared/webAccess';
import { servedTailscaleOrigin } from './mobileTailscale';

const WILDCARD_HOSTS: ReadonlySet<string> = new Set(['0.0.0.0', '::']);
type Interfaces = ReturnType<typeof networkInterfaces>;
const isLoopback = (host: string) => host === 'localhost' || host === '::1' || host.startsWith('127.');
const httpUrl = (host: string, port: number) => `http://${host.includes(':') ? `[${host}]` : host}:${port}`;

/** Tailscale's own interface on Windows and Linux. */
const TAILSCALE_INTERFACE = /^tailscale/i;
/** Any macOS VPN is a `utun`; Tailscale's also has an address in its own IPv6 range, fd7a:115c:a1e0::/48. */
const MACOS_TUNNEL = /^utun/;
const TAILSCALE_IPV6 = /^fd7a:115c:a1e0:/i;
/** 100.64.0.0/10, where Tailscale assigns IPv4 addresses. Some internet providers use it too, so the interface must match as well. */
const TAILSCALE_IPV4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const IPV4_MAPPED = /^::ffff:/;

/** The interface holding `address`, and whether WireGuard encrypts what reaches it. */
function addressKind(address: string, interfaces: Interfaces): 'tailnet' | 'network' {
  if (!TAILSCALE_IPV4.test(address)) return 'network';
  const holder = Object.entries(interfaces).find(([, entries]) => entries?.some((entry) => entry.address === address));
  if (!holder) return 'network';
  const [name, entries] = holder;
  const tailscale = TAILSCALE_INTERFACE.test(name) || (MACOS_TUNNEL.test(name) && entries!.some((entry) => TAILSCALE_IPV6.test(entry.address)));
  return tailscale ? 'tailnet' : 'network';
}

/** Whether a connection came from this machine or over Tailscale. Checks both ends: a LAN device can route to this machine's Tailscale address. */
export function reachesPrivately(socket: Pick<Socket, 'localAddress' | 'remoteAddress'>, interfaces: Interfaces = networkInterfaces()): boolean {
  const local = socket.localAddress?.replace(IPV4_MAPPED, ''), remote = socket.remoteAddress?.replace(IPV4_MAPPED, '');
  if (!local || !remote) return false;
  return (isLoopback(local) && isLoopback(remote)) || (TAILSCALE_IPV4.test(remote) && addressKind(local, interfaces) === 'tailnet');
}

export interface WebEndpoint { host: string; port: number }

/** Addresses the server answers on for its listening host, before any Tailscale Serve proxy. */
export function listenAddresses({ host, port }: WebEndpoint, interfaces = networkInterfaces()): WebAddress[] {
  if (isLoopback(host)) return [{ kind: 'local', url: httpUrl(host, port), interface: null }];
  if (!WILDCARD_HOSTS.has(host)) return [{ kind: addressKind(host, interfaces), url: httpUrl(host, port), interface: null }];
  return Object.entries(interfaces).flatMap(([name, entries = []]) => entries
    .filter((entry) => entry.family === 'IPv4' && !entry.internal)
    .map((entry): WebAddress => ({ kind: addressKind(entry.address, interfaces), url: httpUrl(entry.address, port), interface: name })))
    .sort((a, b) => Number(b.kind === 'tailnet') - Number(a.kind === 'tailnet'));
}

/** Every address that reaches the server, best first. The loopback one is listed only when nothing else is. */
export async function webAddresses(endpoint: WebEndpoint): Promise<WebAddress[]> {
  const direct = listenAddresses(endpoint);
  const served = await servedTailscaleOrigin(httpUrl(WILDCARD_HOSTS.has(endpoint.host) ? '127.0.0.1' : endpoint.host, endpoint.port));
  if (!served) return direct;
  return [{ kind: 'serve', url: served, interface: null }, ...direct.filter((address) => address.kind !== 'local')];
}
