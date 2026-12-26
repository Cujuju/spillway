import { BlockList, isIPv4, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { TAILSCALE_IPV4, TAILSCALE_IPV6, type WebAddress, type WebLanEndpoint } from '@shared/webAccess';
import { servedTailscaleOrigin } from './mobileTailscale';
import { EVERY_INTERFACE } from './webServer';

/** Every interface over IPv6 as well as IPv4. */
const EVERY_INTERFACE_IPV6 = '::';
const WILDCARD_HOSTS: ReadonlySet<string> = new Set([EVERY_INTERFACE, EVERY_INTERFACE_IPV6]);
/** fe80::/10. These need a zone ID, which browsers don't accept in URLs. */
const LINK_LOCAL_IPV6 = /^fe[89ab]/i;
/** Best first. */
const ADDRESS_ORDER: readonly WebAddress['kind'][] = ['serve', 'tailnet', 'network', 'local'];
type Interfaces = ReturnType<typeof networkInterfaces>;
const isLoopback = (host: string) => host === 'localhost' || host === '::1' || host.startsWith('127.');
const httpUrl = (host: string, port: number) => `http://${host.includes(':') ? `[${host}]` : host}:${port}`;

/** Tailscale's own interface on Windows and Linux. */
const TAILSCALE_INTERFACE = /^tailscale/i;
/** Any macOS VPN is a `utun`; Tailscale's also has an address in its own IPv6 range. */
const MACOS_TUNNEL = /^utun/;
const IPV4_MAPPED = /^::ffff:/;
/** Networks that virtual machines, containers and other VPNs make, which other computers rarely reach. */
const VIRTUAL_INTERFACE = /^(vEthernet|VirtualBox|VMware|vmnet|virbr|docker|veth|br-[0-9a-f]{12}|bridge\d|utun|ProtonVPN|WireGuard|wg\d|tun\d)/i;
const isVirtual = (address: WebAddress) => address.interface !== null && VIRTUAL_INTERFACE.test(address.interface);

/** Whether WireGuard encrypts what reaches `address`: internet providers use Tailscale's range too, so the interface must match as well. */
function addressKind(address: string, interfaces: Interfaces): 'tailnet' | 'network' {
  if (!TAILSCALE_IPV4.test(address) && !TAILSCALE_IPV6.test(address)) return 'network';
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

const PRIVATE_IPV4 = new BlockList();
for (const [range, bits] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['127.0.0.0', 8], ['100.64.0.0', 10]] as const) {
  PRIVATE_IPV4.addSubnet(range, bits);
}
/** Whether a connection came from a private IPv4 address, so not from the internet. */
export const fromPrivateNetwork = ({ remoteAddress }: Pick<Socket, 'remoteAddress'>): boolean => {
  const remote = remoteAddress?.replace(IPV4_MAPPED, '') ?? '';
  return isIPv4(remote) && PRIVATE_IPV4.check(remote);
};

/** `lan`: the encrypted local network listener, on every interface, while it is open. */
export interface WebEndpoint { host: string; port: number; lan?: WebLanEndpoint }

/** Addresses the server answers on for its listening host, before any Tailscale Serve proxy. Never empty: loopback stands in when there is no other. */
export function listenAddresses({ host, port, lan }: WebEndpoint, interfaces = networkInterfaces()): WebAddress[] {
  const external = (family: 'IPv4' | 'IPv6') => Object.entries(interfaces).flatMap(([name, entries = []]) => entries
    .filter((entry) => entry.family === family && !entry.internal && !LINK_LOCAL_IPV6.test(entry.address))
    .map((entry) => ({ kind: addressKind(entry.address, interfaces), address: entry.address, interface: name })));
  const plain = (): WebAddress[] => {
    if (isLoopback(host)) return [{ kind: 'local', url: httpUrl(host, port), interface: null }];
    if (!WILDCARD_HOSTS.has(host)) return [{ kind: addressKind(host, interfaces), url: httpUrl(host, port), interface: null }];
    const reachable = [...external('IPv4'), ...(host === EVERY_INTERFACE_IPV6 ? external('IPv6') : [])];
    return reachable.map(({ kind, address, interface: name }) => ({ kind, url: httpUrl(address, port), interface: name }));
  };
  // The encrypted listener is IPv4 only.
  const pinned = !lan ? [] : external('IPv4').filter(({ kind }) => kind === 'network')
    .map(({ kind, address, interface: name }): WebAddress => ({ kind, url: `https://${address}:${lan.port}`, interface: name, pin: lan.pin }));
  // Encrypted addresses replace the plain ones on the same networks. A configured host has no interface name, so any of them replaces it.
  const replaced = (address: WebAddress) => address.kind === 'network' && pinned.some((other) => !address.interface || other.interface === address.interface);
  const addresses = [...plain().filter((address) => !replaced(address)), ...pinned];
  if (addresses.length === 0) return [{ kind: 'local', url: httpUrl(host === EVERY_INTERFACE_IPV6 ? '::1' : '127.0.0.1', port), interface: null }];
  return addresses.sort((a, b) => ADDRESS_ORDER.indexOf(a.kind) - ADDRESS_ORDER.indexOf(b.kind) || Number(isVirtual(a)) - Number(isVirtual(b)));
}

/** Every address that reaches the server, best first. The loopback one is listed only when nothing else is. */
export async function webAddresses(endpoint: WebEndpoint): Promise<WebAddress[]> {
  const direct = listenAddresses(endpoint);
  const served = await servedTailscaleOrigin(httpUrl(WILDCARD_HOSTS.has(endpoint.host) ? '127.0.0.1' : endpoint.host, endpoint.port));
  if (!served) return direct;
  return [{ kind: 'serve', url: served, interface: null }, ...direct.filter((address) => address.kind !== 'local')];
}
