import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createNodeRuntime } from './nodeRuntime';
import { hostRuntime, setHostRuntime } from './runtime';

afterEach(() => {
  setHostRuntime(null);
});

describe('createNodeRuntime', () => {
  it('resolves userDataDir from --user-data-dir, SPILLWAY_DATA_DIR, XDG_CONFIG_HOME, or ~/.config/spillway', () => {
    const fromCli = createNodeRuntime({
      argv: ['--user-data-dir=/tmp/cli-data', '--proxy-endpoint', 'http://127.0.0.1:9999'],
      env: { SPILLWAY_DATA_DIR: '/tmp/env-data', XDG_CONFIG_HOME: '/tmp/xdg' },
    });
    expect(fromCli.userDataDir()).toBe(path.resolve('/tmp/cli-data'));
    expect(fromCli.hasCliSwitch('user-data-dir')).toBe(true);
    expect(fromCli.cliSwitch('user-data-dir')).toBe('/tmp/cli-data');
    expect(fromCli.hasCliSwitch('proxy-endpoint')).toBe(true);
    expect(fromCli.cliSwitch('proxy-endpoint')).toBe('http://127.0.0.1:9999');

    const fromEnv = createNodeRuntime({
      argv: [],
      env: { SPILLWAY_DATA_DIR: '/tmp/env-data', XDG_CONFIG_HOME: '/tmp/xdg' },
    });
    expect(fromEnv.userDataDir()).toBe(path.resolve('/tmp/env-data'));
    expect(fromEnv.appDataDir()).toBe(path.resolve('/tmp/xdg'));

    const fromXdg = createNodeRuntime({
      argv: [],
      env: { XDG_CONFIG_HOME: '/tmp/xdg' },
    });
    expect(fromXdg.userDataDir()).toBe(path.join(path.resolve('/tmp/xdg'), 'spillway'));

    const fromHome = createNodeRuntime({ argv: [], env: {} });
    expect(fromHome.userDataDir()).toBe(path.join(path.resolve(path.join(os.homedir(), '.config')), 'spillway'));
  });

  it('exposes all desktop capabilities as false and disables OS secret encryption', async () => {
    const rt = createNodeRuntime({ argv: [], env: {} });
    expect(rt.capabilities).toEqual({
      dialogs: false,
      tray: false,
      shell: false,
      clipboard: false,
      windowChrome: false,
      powerMonitor: false,
    });
    expect(await rt.secrets.isEncryptionAvailable()).toBe(false);
    await expect(rt.secrets.encrypt('secret')).rejects.toThrow(/unavailable/i);
    await expect(rt.secrets.decrypt(Buffer.from('secret'))).rejects.toThrow(/unavailable/i);
    expect(rt.isReady()).toBe(true);
    expect(() => rt.onResume(() => undefined)()).not.toThrow();
  });

  it('registers and resets the active runtime via setHostRuntime/hostRuntime', () => {
    const custom = createNodeRuntime({ argv: ['--user-data-dir=/tmp/custom'], env: {} });
    setHostRuntime(custom);
    expect(hostRuntime()).toBe(custom);
    setHostRuntime(null);
    expect(hostRuntime()).not.toBe(custom);
  });
});

describe('core backend electron decoupling contract', () => {
  const CORE_MODULES = [
    'runtime.ts',
    'nodeRuntime.ts',
    'paths.ts',
    'settingsStore.ts',
    'activityService.ts',
    'proxySupervisor.ts',
    'proxyIdentity.ts',
    'mobileService.ts',
    'mobileActivityPush.ts',
    'clientDriftService.ts',
    'hourCycle.ts',
    'coreServices.ts',
    'rpcHandlers.ts',
    'ipcArchive.ts',
  ];

  const STATIC_ELECTRON_IMPORT = /(?:^|\n)\s*import\b[^;]*\bfrom\s+['"]electron['"]/;

  it.each(CORE_MODULES)('%s has zero static imports from electron', (file) => {
    const source = readFileSync(path.join(import.meta.dirname, file), 'utf8');
    expect(source).not.toMatch(STATIC_ELECTRON_IMPORT);
  });
});
