import os from 'node:os';
import path from 'node:path';
import type { HostRuntime } from './runtime';

declare const __APP_VERSION__: string | undefined;

export interface NodeRuntimeOptions {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  appPath?: string;
  resourcesPath?: string;
  appVersion?: string;
  isPackaged?: boolean;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

/** Parses `--name`, `--name=value`, and `--name value` flags from argv; stops at `--`. */
function parseCliSwitches(argv: readonly string[]): Map<string, string | null> {
  const switches = new Map<string, string | null>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') break;
    if (!arg.startsWith('--') || arg.length <= 2) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      const name = arg.slice(2, eq);
      const value = arg.slice(eq + 1);
      if (name) switches.set(name, value || null);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      switches.set(name, next || null);
      i++;
    } else {
      switches.set(name, null);
    }
  }
  return switches;
}

/** Pure-Node HostRuntime for headless servers and unit tests (no Electron dependency). */
export function createNodeRuntime(options: NodeRuntimeOptions = {}): HostRuntime {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const switches = parseCliSwitches(argv);
  const appPath = options.appPath ?? process.cwd();
  const appVersion = options.appVersion ?? (typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0');
  const envResourcesDir = env.SPILLWAY_RESOURCES_DIR?.trim();
  const isPackaged = options.isPackaged ?? Boolean(envResourcesDir);

  const appDataDir = (): string => {
    const xdg = env.XDG_CONFIG_HOME?.trim();
    return path.resolve(xdg || path.join(os.homedir(), '.config'));
  };

  const userDataDir = (): string => {
    const cliDir = switches.get('user-data-dir');
    if (cliDir) return path.resolve(cliDir);
    const envDir = env.SPILLWAY_DATA_DIR?.trim();
    if (envDir) return path.resolve(envDir);
    return path.join(appDataDir(), 'spillway');
  };

  const resourcesPath = (): string => {
    if (options.resourcesPath !== undefined) return options.resourcesPath;
    if (envResourcesDir) return path.resolve(envResourcesDir);
    return (process as { resourcesPath?: string }).resourcesPath || path.join(appPath, 'resources');
  };

  return {
    userDataDir,
    appDataDir,
    isPackaged: () => isPackaged,
    isReady: () => true,
    appVersion: () => appVersion,
    appPath: () => appPath,
    resourcesPath,
    systemLocale: () => new Intl.NumberFormat().resolvedOptions().locale,
    cliSwitch: (name) => switches.get(name) ?? null,
    hasCliSwitch: (name) => switches.has(name),
    fetch: (url, init) => (options.fetch ?? globalThis.fetch)(url, init),
    secrets: {
      isEncryptionAvailable: async () => false,
      encrypt: async () => { throw new Error('OS encryption is unavailable'); },
      decrypt: async () => { throw new Error('OS encryption is unavailable'); },
    },
    capabilities: {
      dialogs: false,
      tray: false,
      shell: false,
      clipboard: false,
      windowChrome: false,
      powerMonitor: false,
    },
    onResume: () => () => undefined,
  };
}
