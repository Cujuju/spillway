import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createNodeRuntime } from './nodeRuntime';
import { setHostRuntime } from './runtime';

afterEach(() => {
  vi.unstubAllGlobals();
  setHostRuntime(null);
});

it('resolves the Linux development binary and packaged bin without an exe suffix', async () => {
  let packaged = false;
  setHostRuntime({
    ...createNodeRuntime({ appPath: '/workspace/spillway', resourcesPath: '/opt/spillway/resources' }),
    isPackaged: () => packaged,
  });
  vi.stubGlobal('process', { ...process, platform: 'linux', arch: 'x64', resourcesPath: '/opt/spillway/resources' });
  const { bundledProxyPath, PROXY_EXE_NAME, shellIconPath } = await import('./paths');
  expect(PROXY_EXE_NAME).toBe('cli-proxy-api');
  expect(bundledProxyPath()).toBe(path.join('/workspace/spillway', 'resources/bin/linux-x64/cli-proxy-api'));
  expect(shellIconPath()).toBe(path.join('/workspace/spillway', 'resources/icon.png'));
  packaged = true;
  expect(bundledProxyPath()).toBe(path.join('/opt/spillway/resources', 'bin/cli-proxy-api'));
});
