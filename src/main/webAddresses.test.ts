import type { NetworkInterfaceInfo } from 'node:os';
import { expect, it } from 'vitest';
import { listenAddresses, reachesPrivately } from './webAddresses';

const entry = (address: string, family: 'IPv4' | 'IPv6', internal = false) => ({ address, family, internal }) as NetworkInterfaceInfo;
const interfaces = {
  lo: [entry('127.0.0.1', 'IPv4', true)],
  eth0: [entry('192.168.1.5', 'IPv4'), entry('fe80::1', 'IPv6')],
  tailscale0: [entry('100.64.0.2', 'IPv4')],
};

it('lists the machine addresses only when it listens on all of them', () => {
  expect(listenAddresses({ host: '127.0.0.1', port: 1 }, interfaces)).toEqual([{ kind: 'local', url: 'http://127.0.0.1:1', interface: null }]);
  expect(listenAddresses({ host: '100.64.0.2', port: 1 }, interfaces)).toEqual([{ kind: 'tailnet', url: 'http://100.64.0.2:1', interface: null }]);
  expect(listenAddresses({ host: '0.0.0.0', port: 1 }, interfaces)).toEqual([
    { kind: 'tailnet', url: 'http://100.64.0.2:1', interface: 'tailscale0' },
    { kind: 'network', url: 'http://192.168.1.5:1', interface: 'eth0' },
  ]);
  expect(listenAddresses({ host: 'fd00::1', port: 1 }, interfaces)[0]!.url).toBe('http://[fd00::1]:1');
});

const ipv6Only = {
  lo: [entry('::1', 'IPv6', true)],
  eth0: [entry('2001:db8::5', 'IPv6'), entry('fe80::1', 'IPv6')],
};

it('lists IPv6 addresses only when it listens on them, without link-local ones', () => {
  expect(listenAddresses({ host: '::', port: 1 }, ipv6Only)).toEqual([{ kind: 'network', url: 'http://[2001:db8::5]:1', interface: 'eth0' }]);
  expect(listenAddresses({ host: '::', port: 1 }, {
    eth0: [...ipv6Only.eth0, entry('192.168.1.5', 'IPv4')],
    tailscale0: [entry('fd7a:115c:a1e0::5a01:3', 'IPv6')],
  })).toEqual([
    { kind: 'tailnet', url: 'http://[fd7a:115c:a1e0::5a01:3]:1', interface: 'tailscale0' },
    { kind: 'network', url: 'http://192.168.1.5:1', interface: 'eth0' },
    { kind: 'network', url: 'http://[2001:db8::5]:1', interface: 'eth0' },
  ]);
});

it('falls back to loopback when nothing else is listed', () => {
  const lan = { port: 2, pin: 'ab' };
  const ipv4Loopback = [{ kind: 'local', url: 'http://127.0.0.1:1', interface: null }];
  expect(listenAddresses({ host: '0.0.0.0', port: 1 }, ipv6Only)).toEqual(ipv4Loopback);
  expect(listenAddresses({ host: '0.0.0.0', port: 1, lan }, ipv6Only)).toEqual(ipv4Loopback);
  expect(listenAddresses({ host: '::', port: 1 }, {})).toEqual([{ kind: 'local', url: 'http://[::1]:1', interface: null }]);
});

it('keeps plain addresses on networks the encrypted listener, IPv4 only, has no address on', () => {
  const lan = { port: 2, pin: 'ab' };
  const plain = { kind: 'network', url: 'http://[2001:db8::5]:1', interface: 'eth0' };
  expect(listenAddresses({ host: '::', port: 1, lan }, ipv6Only)).toEqual([plain]);
  expect(listenAddresses({ host: '::', port: 1, lan }, { eth0: [...ipv6Only.eth0, entry('192.168.1.5', 'IPv4')] }))
    .toEqual([{ kind: 'network', url: 'https://192.168.1.5:2', interface: 'eth0', pin: 'ab' }]);
  expect(listenAddresses({ host: '192.168.1.5', port: 1, lan }, interfaces)).toEqual([{ kind: 'network', url: 'https://192.168.1.5:2', interface: 'eth0', pin: 'ab' }]);
});

it('lists encrypted local network addresses in place of plain ones, best first', () => {
  const lan = { port: 2, pin: 'ab' };
  const pinned = { kind: 'network', url: 'https://192.168.1.5:2', interface: 'eth0', pin: 'ab' };
  expect(listenAddresses({ host: '0.0.0.0', port: 1, lan }, interfaces)).toEqual([{ kind: 'tailnet', url: 'http://100.64.0.2:1', interface: 'tailscale0' }, pinned]);
  expect(listenAddresses({ host: '127.0.0.1', port: 1, lan }, interfaces)).toEqual([pinned, { kind: 'local', url: 'http://127.0.0.1:1', interface: null }]);
});

it('lists virtual networks after real ones', () => {
  const listed = listenAddresses({ host: '0.0.0.0', port: 1, lan: { port: 2, pin: 'ab' } }, {
    'vEthernet (WSL)': [entry('172.25.16.1', 'IPv4')], ProtonVPN: [entry('10.2.0.2', 'IPv4')], ...interfaces,
  });
  expect(listed.map((address) => address.interface)).toEqual(['tailscale0', 'eth0', 'vEthernet (WSL)', 'ProtonVPN']);
});

it.each([
  ['127.0.0.1', '127.0.0.1', true],
  ['::ffff:127.0.0.1', '::ffff:127.0.0.1', true],
  ['100.64.0.2', '100.64.0.9', true],
  ['192.168.1.5', '192.168.1.9', false],
  // A LAN device routing to this machine's Tailscale address.
  ['100.64.0.2', '192.168.1.9', false],
  // Another VPN's tunnel on macOS, then Tailscale's.
  ['100.80.0.3', '100.80.0.9', false],
  ['100.90.0.3', '100.90.0.9', true],
  // An internet provider's shared address range on an ordinary interface.
  ['100.70.0.3', '100.70.0.9', false],
  [undefined, undefined, false],
])('answers a connection to %s from %s without local network access: %s', (localAddress, remoteAddress, expected) => {
  expect(reachesPrivately({ localAddress, remoteAddress }, {
    ...interfaces, wan0: [entry('100.70.0.3', 'IPv4')],
    utun4: [entry('100.80.0.3', 'IPv4'), entry('fd00::3', 'IPv6')], utun5: [entry('100.90.0.3', 'IPv4'), entry('fd7a:115c:a1e0::5a01:3', 'IPv6')],
  })).toBe(expected);
});
