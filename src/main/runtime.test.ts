import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { BuildEnvironment, createIdResolver, parseSync, resolveConfig } from 'vite';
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

describe('headless runtime dependencies', () => {
  it('keeps Electron out of the static dependency graph', async () => {
    const root = path.resolve(import.meta.dirname, '../..');
    const config = await resolveConfig({
      root,
      configFile: false,
      resolve: { alias: { '@shared': path.join(root, 'src/shared') } },
      environments: { ssr: { resolve: { conditions: ['cujuju-source', 'node'], noExternal: true } } },
    }, 'build');
    const environment = new BuildEnvironment('ssr', config);
    const resolveImport = createIdResolver(config);
    const visited = new Set<string>();
    const electronImports: string[] = [];

    async function visit(file: string, parents: string[]): Promise<void> {
      if (visited.has(file)) return;
      visited.add(file);
      const chain = [...parents, path.relative(root, file)];
      const { program, errors } = parseSync(file, readFileSync(file, 'utf8'));
      expect(errors, file).toEqual([]);

      for (const declaration of program.body) {
        switch (declaration.type) {
          case 'ImportDeclaration':
            if (declaration.importKind === 'type' || (declaration.specifiers.length > 0 &&
              declaration.specifiers.every((s) => s.type === 'ImportSpecifier' && s.importKind === 'type'))) continue;
            break;
          case 'ExportNamedDeclaration':
            if (declaration.exportKind === 'type' || (declaration.specifiers.length > 0 &&
              declaration.specifiers.every((s) => s.exportKind === 'type'))) continue;
            break;
          case 'ExportAllDeclaration':
            if (declaration.exportKind === 'type') continue;
            break;
          default:
            continue;
        }

        const specifier = declaration.source?.value;
        if (!specifier || isBuiltin(specifier)) continue;
        if (specifier === 'electron') {
          electronImports.push([...chain, specifier].join(' → '));
          continue;
        }
        const dependency = await resolveImport(environment, specifier, file);
        if (!dependency) throw new Error(`Cannot resolve ${specifier} from ${file}`);
        await visit(path.resolve(dependency.split('?')[0]!), chain);
      }
    }

    for (const entry of ['coreServices.ts', 'rpcHandlers.ts', 'nodeRuntime.ts', 'webServer.ts', 'headless.ts']) {
      await visit(path.join(import.meta.dirname, entry), []);
    }
    expect(electronImports).toEqual([]);
  });
});
