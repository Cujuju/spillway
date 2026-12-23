import { expect, it, vi } from 'vitest';
import { webAccessHandlers } from './webAccessHandlers';
import type { WebServer } from './webServer';

vi.mock('./settingsStore', () => ({ getSecrets: () => ({ webInstanceId: 'id' }) }));
vi.mock('./mobilePairing', () => ({ desktopMachineName: () => 'desk' }));
vi.mock('./paths', () => ({ appPaths: { webLoginCodesDir: '' } }));
vi.mock('./webLoginCodes', () => ({ issueLoginCode: () => 'code' }));

it('invites other Spillways only to encrypted addresses', async () => {
  const { webInvite } = webAccessHandlers({
    server: () => ({}) as WebServer,
    addresses: async () => [
      { kind: 'tailnet', url: 'http://100.64.0.2:1', interface: 'tailscale0' },
      { kind: 'network', url: 'http://192.168.1.5:1', interface: 'eth0' },
      { kind: 'network', url: 'http://[2001:db8::5]:1', interface: 'eth0' },
      { kind: 'network', url: 'https://192.168.1.5:2', interface: 'eth0', pin: 'pin' },
    ],
  });
  expect(await webInvite()).toEqual({ code: 'code', instance: 'id', urls: ['http://100.64.0.2:1'], pinned: { urls: ['https://192.168.1.5:2'], pin: 'pin' } });
});
