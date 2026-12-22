import type { NetworkInterfaceInfo } from 'node:os';
import { expect, it } from 'vitest';
import { listenAddresses } from './webAddresses';

const entry = (address: string, family: 'IPv4' | 'IPv6', internal = false) => ({ address, family, internal }) as NetworkInterfaceInfo;
const interfaces = {
  lo: [entry('127.0.0.1', 'IPv4', true)],
  eth0: [entry('192.168.1.5', 'IPv4'), entry('fe80::1', 'IPv6')],
  tailscale0: [entry('100.64.0.2', 'IPv4')],
};

it('lists the machine addresses only when it listens on all of them', () => {
  expect(listenAddresses({ host: '127.0.0.1', port: 1 }, interfaces)).toEqual([{ kind: 'local', url: 'http://127.0.0.1:1', interface: null }]);
  expect(listenAddresses({ host: '100.64.0.2', port: 1 }, interfaces)).toEqual([{ kind: 'network', url: 'http://100.64.0.2:1', interface: null }]);
  expect(listenAddresses({ host: '0.0.0.0', port: 1 }, interfaces)).toEqual([
    { kind: 'network', url: 'http://192.168.1.5:1', interface: 'eth0' },
    { kind: 'network', url: 'http://100.64.0.2:1', interface: 'tailscale0' },
  ]);
  expect(listenAddresses({ host: 'fd00::1', port: 1 }, interfaces)[0]!.url).toBe('http://[fd00::1]:1');
});
