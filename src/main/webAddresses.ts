import type { Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { WebAddress, WebLanEndpoint } from '@shared/webAccess';
import { servedTailscaleOrigin } from './mobileTailscale';
import { EVERY_INTERFACE } from './webServer';

const WILDCARD_HOSTS: ReadonlySet<string> = new Set([EVERY_INTERFACE, '::']);
/** Best first. */
const ADDRESS_ORDER: readonly WebAddress['kind'][] = ['serve', 'tailnet', 'network', 'local'];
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

/** `lan`: the encrypted local network listener, on every interface, while it is open. */
export interface WebEndpoint { host: string; port: number; lan?: WebLanEndpoint }

/** Addresses the server answers on for its listening host, before any Tailscale Serve proxy. */
export function listenAddresses({ host, port, lan }: WebEndpoint, interfaces = networkInterfaces()): WebAddress[] {
  const external = Object.entries(interfaces).flatMap(([name, entries = []]) => entries
    .filter((entry) => entry.family === 'IPv4' && !entry.internal)
    .map((entry) => ({ kind: addressKind(entry.address, interfaces), address: entry.address, interface: name })));
  const plain = (): WebAddress[] => {
    if (isLoopback(host)) return [{ kind: 'local', url: httpUrl(host, port), interface: null }];
    if (!WILDCARD_HOSTS.has(host)) return [{ kind: addressKind(host, interfaces), url: httpUrl(host, port), interface: null }];
    return external.map(({ kind, address, interface: name }) => ({ kind, url: httpUrl(address, port), interface: name }));
  };
  // Encrypted addresses replace the plain ones on the same networks.
  const pinned = lan && external.filter(({ kind }) => kind === 'network')
    .map(({ kind, address, interface: name }): WebAddress => ({ kind, url: `https://${address}:${lan.port}`, interface: name, pin: lan.pin }));
  const addresses = pinned ? [...plain().filter(({ kind }) => kind !== 'network'), ...pinned] : plain();
  return addresses.sort((a, b) => ADDRESS_ORDER.indexOf(a.kind) - ADDRESS_ORDER.indexOf(b.kind));
}

/** Every address that reaches the server, best first. The loopback one is listed only when nothing else is. */
export async function webAddresses(endpoint: WebEndpoint): Promise<WebAddress[]> {
  const direct = listenAddresses(endpoint);
  const served = await servedTailscaleOrigin(httpUrl(WILDCARD_HOSTS.has(endpoint.host) ? '127.0.0.1' : endpoint.host, endpoint.port));
  if (!served) return direct;
  return [{ kind: 'serve', url: served, interface: null }, ...direct.filter((address) => address.kind !== 'local')];
}
